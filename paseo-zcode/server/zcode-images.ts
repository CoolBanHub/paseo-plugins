import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import {
  ZCODE_IMAGE_ITEM_KIND,
  ZCODE_IMAGE_ITEM_VERSION,
  ZCODE_PLUGIN_ID,
  zcodeImageItemDataSchema,
  zcodeImageRefSchema,
  type ZcodeImageLoadResult,
  type ZcodeImageRef,
} from "../shared/zcode-images";
import { zcodeSessionStorePath } from "./zcode-branch";
import { imageMimeType, imageSize } from "./image-bytes";

/**
 * The images ZCode tools return, and the timeline rows that show them.
 *
 * ZCode keeps what it showed the model in an artifact store under its home
 * (`cli/artifacts/<session>/…`), as a data URL written as text or as the bytes
 * themselves, and records each one on the tool call's part in its session
 * store as an attachment naming that artifact. None of that reaches the
 * app-server's protocol: a tool result event carries only the text beside the
 * image (`[Attached image/png: Read image]`), and the snapshots `session/read`
 * and `session/messages` return leave a tool part's attachments out. So both
 * are read from disk, the way the plugin reads the session store for a
 * rewound session's active branch.
 */

/** One image a tool returned, as the session store records it. */
export interface ZcodeToolImage {
  /** `zcode-artifact://<session>/<artifact>`: where ZCode kept what it showed the model. */
  uri: string;
  mime: string;
}

/** A tool call's part as stored, with the images ZCode attached to its result. */
export interface ZcodeToolPart {
  callId: string;
  images: ZcodeToolImage[];
}

/** Rows enough for any tool result; a tool that returns more is not one to unfold in a timeline. */
const MAX_IMAGES = 20;
/** ZCode shrinks what it shows the model far below this; a larger file is not one of its images. */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
/** An artifact written as a data URL is its image in base64, which is a third longer. */
const MAX_FILE_BYTES = 48 * 1024 * 1024;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** What a stored record says; undefined for text that is not JSON. */
function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A tool part of the session store, with the images attached to its result.
 * ZCode files what it attached behind the call's id, naming each by the
 * artifact that holds it.
 */
export function parseZcodeToolPart(value: unknown): ZcodeToolPart | undefined {
  const record = object(value);
  // The store spells the call's id `callID`, where the app-server's snapshots spell it `callId`.
  if (!record || record.type !== "tool" || typeof record.callID !== "string" || !record.callID) return undefined;
  const callId = record.callID;
  const state = object(record.state);
  const attachments = Array.isArray(state?.attachments) ? state.attachments : [];
  const images: ZcodeToolImage[] = [];
  for (const entry of attachments) {
    const attachment = object(entry);
    if (!attachment) continue;
    // ZCode's own reader looks for the artifact behind the attachment's
    // metadata first, and at its URL second.
    const artifactUri = object(attachment.metadata)?.artifactUri;
    const uri = [artifactUri, attachment.url].find((candidate): candidate is string =>
      typeof candidate === "string" && candidate.startsWith("zcode-artifact://"));
    if (!uri || typeof attachment.mime !== "string" || !attachment.mime.startsWith("image/")) continue;
    images.push({ uri, mime: attachment.mime });
    if (images.length >= MAX_IMAGES) break;
  }
  if (!images.length) return undefined;
  return { callId, images };
}

/**
 * The tool calls with images that the session store holds for a session, by
 * call id. `createdSince` leaves out parts created before that time (in
 * milliseconds), which keeps a replay's read to the messages it shows;
 * `updatedSince` leaves out parts last written before then, which keeps a
 * live check to the step at hand. Undefined when the store cannot be read —
 * another platform, a changed schema — as with a rewound session's branch
 * record.
 */
export async function readZcodeToolParts(
  sessionId: string,
  options: { createdSince?: number; updatedSince?: number; storePath?: string } = {},
): Promise<Map<string, ZcodeToolPart> | undefined> {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(options.storePath ?? zcodeSessionStorePath(), { readOnly: true });
    try {
      // Only a part with an attachment is parsed at all; the others hold
      // tool output, which a long session has plenty of.
      const rows = database.prepare(
        "SELECT data FROM part WHERE session_id = ?"
        + (options.createdSince === undefined ? "" : " AND time_created >= ?")
        + (options.updatedSince === undefined ? "" : " AND time_updated >= ?")
        + " AND data LIKE '%\"attachments\"%'",
      ).all(...[
        sessionId,
        ...(options.createdSince === undefined ? [] : [options.createdSince]),
        ...(options.updatedSince === undefined ? [] : [options.updatedSince]),
      ]);
      const parts = new Map<string, ZcodeToolPart>();
      for (const row of rows as Array<{ data?: unknown }>) {
        // The store keeps the part as JSON text; a reader that hands it back as bytes says the same thing.
        const text = typeof row.data === "string" ? row.data : row.data instanceof Uint8Array ? Buffer.from(row.data).toString("utf8") : undefined;
        const part = text === undefined ? undefined : parseZcodeToolPart(json(text));
        if (part) parts.set(part.callId, part);
      }
      return parts;
    } finally {
      database.close();
    }
  } catch {
    return undefined;
  }
}

/** When the oldest of a snapshot's messages was created, in milliseconds; undefined when it does not say. */
function oldestMessageTime(messages: unknown): number | undefined {
  if (!Array.isArray(messages)) return undefined;
  let oldest: number | undefined;
  for (const raw of messages) {
    const time = object(object(object(raw)?.info)?.time)?.created;
    if (typeof time !== "number" || !Number.isFinite(time)) continue;
    oldest = oldest === undefined ? time : Math.min(oldest, time);
  }
  return oldest;
}

/**
 * The images of the tool calls among the messages a replay shows, by call id.
 * Only parts created as early as the oldest of those messages are read, so a
 * long session is not walked whole for its newest window.
 */
export async function readZcodeHistoryImages(
  sessionId: string,
  messages: unknown,
  storePath: string = zcodeSessionStorePath(),
): Promise<Map<string, readonly ZcodeToolImage[]> | undefined> {
  const oldest = oldestMessageTime(messages);
  const parts = await readZcodeToolParts(sessionId, { createdSince: oldest === undefined ? undefined : oldest - 1_000, storePath });
  if (!parts) return undefined;
  return new Map([...parts].map(([callId, part]) => [callId, part.images] as const));
}

/** ZCode's home, where it keeps its session store and its artifacts. */
export function zcodeHome(): string {
  return join(homedir(), ".zcode");
}

/** The name ZCode files a session's or a tool call's artifacts under: its id, with anything but a filename character made `_`. */
function storageName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "unknown";
}

/** The session and the artifact an artifact URI names; undefined for anything else, or a name that could leave the store. */
export function parseZcodeArtifactUri(uri: string): { sessionId: string; artifactId: string } | undefined {
  const match = /^zcode-artifact:\/\/([^/]+)\/([^/]+)$/.exec(uri);
  if (!match) return undefined;
  const decoded = match.slice(1).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return undefined;
    }
  });
  const inside = (value: string | undefined): value is string =>
    typeof value === "string" && !!value && value !== "." && value !== ".." && !/[/\\\0]/.test(value);
  const [sessionId, artifactId] = decoded;
  if (!inside(sessionId) || !inside(artifactId)) return undefined;
  return { sessionId, artifactId };
}

/**
 * Where ZCode keeps the image a reference names: in the session's artifact
 * directory, the one file whose name carries the artifact's id — the rule
 * ZCode's own artifact store reads by.
 */
export async function zcodeArtifactFile(uri: string, home: string = zcodeHome()): Promise<string | undefined> {
  const parsed = parseZcodeArtifactUri(uri);
  if (!parsed) return undefined;
  const directory = join(home, "cli", "artifacts", storageName(parsed.sessionId));
  try {
    const name = (await readdir(directory)).find((entry) => entry.includes(parsed.artifactId));
    return name ? join(directory, name) : undefined;
  } catch {
    // No artifacts for this session, or none this side may list.
    return undefined;
  }
}

/**
 * The image in an artifact file: a data URL ZCode wrote as text, or the bytes
 * themselves. A head of a data URL is enough for a header, and decodes as far as it goes.
 */
function imageBytes(content: Buffer): Uint8Array | undefined {
  if (content.subarray(0, 5).toString("latin1") !== "data:") return content;
  const comma = content.indexOf(",");
  if (comma < 0) return undefined;
  return Buffer.from(content.toString("latin1", comma + 1), "base64");
}

/** Where the bytes of a reference are looked for: ZCode's artifact first, then the file the tool read. */
async function imageSources(ref: Pick<ZcodeImageRef, "uri" | "path">, home: string): Promise<string[]> {
  const sources: string[] = [];
  const artifact = await zcodeArtifactFile(ref.uri, home);
  if (artifact) sources.push(artifact);
  // A relative path was resolved against a working directory this side no longer knows.
  if (ref.path && isAbsolute(ref.path)) sources.push(ref.path);
  return sources;
}

/**
 * The file as a data URL, when it holds an image this side can name; null
 * when the file is there and holds nothing this side shows; undefined when
 * there is no such file.
 */
async function readImage(file: string): Promise<string | null | undefined> {
  try {
    const stats = await stat(file);
    if (!stats.isFile()) return undefined;
    if (stats.size === 0 || stats.size > MAX_FILE_BYTES) return null;
    const bytes = imageBytes(await readFile(file));
    if (!bytes || bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null;
    const mimeType = imageMimeType(bytes);
    return mimeType ? `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}` : null;
  } catch {
    // Gone or unreadable: nothing here for this row.
    return undefined;
  }
}

/** Enough of a file for any image header, however long the segments before a JPEG's frame are. */
const HEAD_BYTES = 256 * 1024;

async function readHead(file: string): Promise<Buffer | undefined> {
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * Sizes by reference, so a row that is emitted again — a child transcript
 * that is polled, a timeline that is rebuilt — is not read off the disk for
 * each of them.
 */
const imageSizes = new Map<string, Promise<{ width: number; height: number } | undefined>>();
const SIZES_KEEP = 256;

/**
 * The pixel size of the image a reference names, read off its file's head;
 * undefined when the file is not there or is no image this side names. A row
 * is laid out to this size before its image has loaded.
 */
export function zcodeImageSize(
  ref: Pick<ZcodeImageRef, "uri" | "path">,
  home: string = zcodeHome(),
): Promise<{ width: number; height: number } | undefined> {
  const key = `${ref.uri}\n${ref.path ?? ""}`;
  const cached = imageSizes.get(key);
  if (cached) return cached;
  const request = (async () => {
    for (const source of await imageSources(ref, home)) {
      const head = await readHead(source);
      const bytes = head && imageBytes(head);
      const size = bytes ? imageSize(bytes) : undefined;
      if (size) return size;
    }
    return undefined;
  })();
  imageSizes.set(key, request);
  const oldest = imageSizes.keys().next().value;
  if (imageSizes.size > SIZES_KEEP && oldest !== undefined) imageSizes.delete(oldest);
  // An image that was not there yet is looked for again next time.
  void request.then((size) => {
    if (!size) imageSizes.delete(key);
  });
  return request;
}

/**
 * The file a tool call read, as an absolute path: where a row falls back to
 * should ZCode stop keeping the image. A relative one was resolved against a
 * working directory that a replay no longer knows, so it names nothing.
 */
export function zcodeToolSourceFile(input: Record<string, unknown> | undefined): string | undefined {
  const file = input?.file_path ?? input?.filePath ?? input?.path;
  return typeof file === "string" && isAbsolute(file) ? file : undefined;
}

/** The rows that show a tool call's images, in the order ZCode attached them; each has its size put in by `withZcodeImageSizes`. */
export function zcodeImageItems(
  callId: string,
  tool: string,
  images: readonly ZcodeToolImage[],
  path?: string,
): ProviderTimelineItem[] {
  if (!images.length) return [];
  // A path the daemon could not find again is left out rather than shown.
  const file = path && isAbsolute(path) ? path : undefined;
  return images.map((image, index): ProviderTimelineItem => ({
    type: "plugin",
    id: `${callId}:image:${index}`,
    pluginId: ZCODE_PLUGIN_ID,
    kind: ZCODE_IMAGE_ITEM_KIND,
    version: ZCODE_IMAGE_ITEM_VERSION,
    data: {
      callId,
      tool,
      image: { uri: image.uri, ...(file ? { path: file } : {}) },
    },
  }));
}

/**
 * `items` with each image row carrying its image's pixel size, where its file
 * says one. The same array when nothing was added.
 */
export async function withZcodeImageSizes(
  items: readonly ProviderTimelineItem[],
  home: string = zcodeHome(),
): Promise<ProviderTimelineItem[]> {
  let changed = false;
  const sized = await Promise.all(items.map(async (item): Promise<ProviderTimelineItem> => {
    if (item.type !== "plugin" || item.kind !== ZCODE_IMAGE_ITEM_KIND) return item;
    const data = zcodeImageItemDataSchema.parse(item.data);
    const size = await zcodeImageSize(data.image, home);
    if (!size) return item;
    changed = true;
    return { ...item, data: { ...data, image: { ...data.image, width: size.width, height: size.height } } };
  }));
  return changed ? sized : [...items];
}

/**
 * The bytes of one image a tool returned, as the data URL its row shows.
 * Only bytes that are an image are served, so a reference is no way to read
 * some other file off the daemon's disk.
 */
export async function loadZcodeImage(ref: ZcodeImageRef, home: string = zcodeHome()): Promise<ZcodeImageLoadResult> {
  // A reference is checked here too, whoever hands it over: its URI is turned
  // into a directory and a file name below.
  const parsed = zcodeImageRefSchema.safeParse(ref);
  if (!parsed.success) return { ok: false, error: "不是 ZCode 的图片引用", dataUrl: "" };
  let kept = false;
  for (const source of await imageSources(parsed.data, home)) {
    const dataUrl = await readImage(source);
    if (dataUrl) return { ok: true, error: null, dataUrl };
    if (dataUrl === null) kept = true;
  }
  // ZCode still has the image, or the file the tool read is still there, but it holds no picture this side shows.
  return kept
    ? { ok: false, error: "这张图片的格式或大小这里显示不了", dataUrl: "" }
    : { ok: false, error: "ZCode 已不再保留这张图片，读取它的原文件也已不存在", dataUrl: "" };
}
