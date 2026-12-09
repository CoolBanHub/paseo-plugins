import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { dshHistoryTimelineItems } from "../server/history-replay.ts";
import { imageMimeType, imageSize } from "../server/image-bytes.ts";
import { dshImageObjectPath, loadDshImage } from "../server/dsh-images.ts";
import { DSH_PTC_RESULT_METHOD, dshPtcTimelineUpdates } from "../server/ptc-present.ts";
import { DSH_TOOL_CALL_METHOD, DSH_TOOL_RESULT_METHOD, dshToolTimelineUpdates } from "../server/tool-present.ts";
import { dshImageItems, imagesInAcpContent, imagesInDshContent, replayedSourceFile, toolSourceFile } from "../server/tool-images.ts";
import type { DshSessionEvent } from "../server/probe-cleanup.ts";
import { DSH_IMAGE_ITEM_KIND, DSH_PLUGIN_ID, dshImageItemDataSchema } from "../shared/dsh-images.ts";

// Images dsh tools return: the reference each path that reports one is read
// into, the timeline rows built from it, and where the daemon finds the bytes
// a row asks for. The connector's own part is in ptc-present.test.mts.

/** A 1x1 opaque PNG, and the digest dsh's store files it under. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const PNG_ID = "sha256:b1ff9c8ea3a780bad09b346c423d2d0e46815926879b18e841d928376a946640";
const PNG_URL = `data:image/png;base64,${PNG}`;
/** A 2x3 opaque PNG, for when two images must not be mistaken for one. */
const OTHER_ID = "sha256:0e8f380e3731a14269d1f9796d38255651020548b5e42236415c1a03ea45bf63";

function pngBytes(): Buffer {
  return Buffer.from(PNG, "base64");
}

function temporaryHome(): string {
  return mkdtempSync(join(tmpdir(), "dsh-tool-images-"));
}

/** File `bytes` in a dsh home the way dsh's store keeps the image `attachmentId` names. */
function storeImage(home: string, attachmentId: string, bytes: Buffer): void {
  const file = dshImageObjectPath(attachmentId, home);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

/** A PNG declaring `width` x `height`: the 1x1 one, with its header chunk rewritten. */
function pngHeader(width: number, height: number): Buffer {
  const bytes = pngBytes();
  const header = Buffer.from(bytes.subarray(0, 24));
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return Buffer.concat([header, bytes.subarray(24)]);
}

/** A GIF's logical screen descriptor, declaring `width` x `height`. */
function gifHeader(width: number, height: number): Buffer {
  const bytes = Buffer.from("GIF89a\x00\x00\x00\x00\x00\x00", "latin1");
  bytes.writeUInt16LE(width, 6);
  bytes.writeUInt16LE(height, 8);
  return bytes;
}

/**
 * A JPEG whose frame header (`frame`, SOF0 unless said) declares `width` x
 * `height`, behind the segments encoders write before it; with `padding`,
 * behind fill bytes and a standalone marker too.
 */
function jpegHeader(width: number, height: number, { frame = 0xc0, padding = false } = {}): Buffer {
  const segment = (marker: number, payload: number[]) => Buffer.from([0xff, marker, 0, payload.length + 2, ...payload]);
  // Quantization table, then the frame header: precision, height, width, three components.
  const table = segment(0xdb, [0, ...Array<number>(64).fill(1)]);
  const header = segment(frame, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 0x11, 0x22, 0x33]);
  const jfif = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0]);
  const before = padding
    // A standalone marker, then fill bytes before the APP1 marker the scan has to step over.
    ? [Buffer.from([0xff, 0xd8]), jfif, Buffer.from([0xff, 0x01]), Buffer.from([0xff]), segment(0xe1, [0x45, 0x78, 0x69, 0x66]), table]
    : [Buffer.from([0xff, 0xd8]), jfif, table];
  return Buffer.concat([...before, header, segment(0xc4, [0, 1, 1]), segment(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]), Buffer.from([0xff, 0xd9])]);
}

/** A WebP file around one chunk's `payload`; `size` of the file's header is not read. */
function webpHeader(kind: string, payload: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from("RIFF", "latin1"), Buffer.alloc(4), Buffer.from("WEBP", "latin1"), Buffer.from(kind, "latin1"), Buffer.alloc(4), payload,
  ]);
}

/** The three layouts a WebP image comes in, each declaring `width` x `height`. */
function webpPayloads(width: number, height: number): Array<[string, Buffer]> {
  const small = (value: number) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
  const bits = (width - 1) | ((height - 1) << 14);
  return [
    ["VP8X", Buffer.from([0, 0, 0, 0, ...small(width - 1), ...small(height - 1), 0])],
    ["VP8L", Buffer.from([0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff, 0])],
    ["VP8 ", Buffer.from([0x10, 0x02, 0, 0x9d, 0x01, 0x2a, width & 0xff, (width >> 8) & 0x3f, height & 0xff, (height >> 8) & 0x3f, 0])],
  ];
}

/** The rows of the timeline updates a transformer returned. */
function rows(updates: ReadonlyArray<{ type: string; item?: ProviderTimelineItem }> | null | undefined): ProviderTimelineItem[] {
  return (updates ?? []).flatMap((update) => update.type === "timeline" ? [update.item as ProviderTimelineItem] : []);
}

/** The one plugin row of `items`, failing when there is not exactly one. */
function imageRow(items: readonly ProviderTimelineItem[]): Extract<ProviderTimelineItem, { type: "plugin" }> {
  const plugins = items.filter((item) => item.type === "plugin");
  assert.equal(plugins.length, 1, `expected one image row, got ${plugins.length}`);
  const row = plugins[0];
  if (row.type !== "plugin") throw new Error("unreachable");
  return row;
}

test("an image on the ACP wire becomes dsh's own reference to it, at the size its bytes declare", () => {
  const images = imagesInAcpContent([
    { type: "content", content: { type: "text", text: "<path>/tmp/a.png</path>" } },
    { type: "content", content: { type: "image", data: PNG, mimeType: "image/png" } },
  ]);
  assert.deepEqual(images, [{ attachmentId: PNG_ID, width: 1, height: 1 }]);
});

test("ACP content without a usable image yields none", () => {
  assert.deepEqual(imagesInAcpContent(undefined), []);
  assert.deepEqual(imagesInAcpContent("not blocks"), []);
  assert.deepEqual(imagesInAcpContent([{ type: "content", content: { type: "text", text: "only text" } }]), []);
  assert.deepEqual(imagesInAcpContent([{ type: "content", content: { type: "image", data: 42 } }]), []);
  // Base64 that decodes to nothing is not an image either.
  assert.deepEqual(imagesInAcpContent([{ type: "content", content: { type: "image", data: "!!!!" } }]), []);
  // Bytes that are none of dsh's image types get no row, rather than one that cannot load.
  const notAnImage = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64");
  assert.deepEqual(imagesInAcpContent([{ type: "content", content: { type: "image", data: notAnImage, mimeType: "image/svg+xml" } }]), []);
});

test("dsh's own events reference their images by attachment, never by bytes", () => {
  const images = imagesInDshContent([
    { type: "text", text: "envelope" },
    { type: "image", attachment: { attachmentId: PNG_ID, mediaType: "image/png", bytes: 69, width: 1, height: 1, name: "a.png" } },
    { type: "image", attachment: { attachmentId: "not-a-digest" } },
    { type: "file", attachment: { attachmentId: PNG_ID, name: "a.txt" } },
  ]);
  assert.deepEqual(images, [{ attachmentId: PNG_ID, width: 1, height: 1 }]);
});

test("each image of a finished call is a plugin row after the call's own", () => {
  const items = rows(dshToolTimelineUpdates(DSH_TOOL_RESULT_METHOD, {
    callId: "call-1",
    name: "read_image",
    status: "completed",
    isError: false,
    arguments: { file_path: "/tmp/a.png" },
    output: "<path>/tmp/a.png</path>\n<type>image</type>",
    images: [{ attachmentId: PNG_ID }, { attachmentId: "not-a-digest" }],
    file: "/tmp/a.png",
  }, "paseo-session"));
  assert.deepEqual(items.map((item) => item.type), ["tool_call", "plugin"]);
  assert.equal(items[0].type === "tool_call" && items[0].status, "completed");
  const row = imageRow(items);
  assert.deepEqual(row, {
    type: "plugin",
    id: "call-1:image:0",
    pluginId: DSH_PLUGIN_ID,
    kind: DSH_IMAGE_ITEM_KIND,
    version: 1,
    data: { callId: "call-1", tool: "read_image", image: { attachmentId: PNG_ID, path: "/tmp/a.png" } },
  });
  // What the row carries is what its renderer's schema accepts.
  assert.deepEqual(dshImageItemDataSchema.parse(row.data), row.data);
});

test("several images become several rows; a size dsh sent comes along", () => {
  const items = dshImageItems("call-1", "screenshot", undefined, [
    { attachmentId: PNG_ID, width: 1, height: 1 },
    { attachmentId: OTHER_ID },
  ]);
  assert.deepEqual(items.map((item) => item.id), ["call-1:image:0", "call-1:image:1"]);
  assert.deepEqual(items.map((item) => item.type === "plugin" ? item.data : null), [
    { callId: "call-1", tool: "screenshot", image: { attachmentId: PNG_ID, width: 1, height: 1 } },
    { callId: "call-1", tool: "screenshot", image: { attachmentId: OTHER_ID } },
  ]);
  // A size dsh only half reported is no size to lay out by.
  const halfReported = imageRow(dshImageItems("call-1", "screenshot", undefined, [{ attachmentId: OTHER_ID, width: 4 }]));
  assert.deepEqual(halfReported.data, { callId: "call-1", tool: "screenshot", image: { attachmentId: OTHER_ID } });
  // A path the daemon could not find again is left out, not shown.
  const unreachable = imageRow(dshImageItems("call-1", "read_image", "a.png", [{ attachmentId: OTHER_ID }]));
  assert.deepEqual(unreachable.data, { callId: "call-1", tool: "read_image", image: { attachmentId: OTHER_ID } });
});

test("the file a call read is named by an absolute path, resolved against the session's working directory", () => {
  assert.equal(toolSourceFile({ file_path: "/tmp/a.png" }, undefined), "/tmp/a.png");
  assert.equal(toolSourceFile({ file_path: "a.png" }, "/tmp"), "/tmp/a.png");
  assert.equal(toolSourceFile({ file_path: "../shots/a.png" }, "/tmp/work"), "/tmp/shots/a.png");
  assert.equal(toolSourceFile({ path: "/tmp/b.png" }, undefined), "/tmp/b.png");
  // Without the directory a relative name cannot be found again.
  assert.equal(toolSourceFile({ file_path: "a.png" }, undefined), undefined);
  // A call that names no file.
  assert.equal(toolSourceFile({ command: "ls" }, "/tmp"), undefined);
  assert.equal(toolSourceFile(undefined, "/tmp"), undefined);
  assert.equal(toolSourceFile({ file_path: "" }, "/tmp"), undefined);
});

test("a replayed call is named by the path dsh resolved it to, else by an absolute argument", () => {
  // dsh records the resolved path beside the result, and it may differ from
  // what the model asked for: a symlinked directory, a relative name.
  assert.equal(replayedSourceFile({ meta: { path: "/private/tmp/a.png" } }, { file_path: "a.png" }), "/private/tmp/a.png");
  assert.equal(replayedSourceFile({}, { file_path: "/tmp/a.png" }), "/tmp/a.png");
  // A replay has no working directory, so a relative argument alone names nothing.
  assert.equal(replayedSourceFile({}, { file_path: "a.png" }), undefined);
  assert.equal(replayedSourceFile({ meta: { path: "" } }, undefined), undefined);
});

test("a call that is still running, or failed, or returned no image, adds no image row", () => {
  const images = [{ attachmentId: PNG_ID }];
  const types = (method: string, params: Record<string, unknown>) =>
    rows(dshToolTimelineUpdates(method, params, "paseo-session")).map((item) => item.type);
  assert.deepEqual(types(DSH_TOOL_CALL_METHOD, { callId: "c", name: "read_image", images }), ["tool_call"]);
  assert.deepEqual(types(DSH_TOOL_RESULT_METHOD, { callId: "c", name: "read_image", status: "pending", images }), ["tool_call"]);
  assert.deepEqual(types(DSH_TOOL_RESULT_METHOD, { callId: "c", name: "read_image", isError: true, images }), ["tool_call"]);
  assert.deepEqual(types(DSH_TOOL_RESULT_METHOD, { callId: "c", name: "bash", status: "completed", output: "ok" }), ["tool_call"]);
  // A result that reports no status is a finished one.
  assert.deepEqual(types(DSH_TOOL_RESULT_METHOD, { callId: "c", name: "read_image", images }), ["tool_call", "plugin"]);
});

test("a PTC sub-call's images follow its row the same way", () => {
  const items = rows(dshPtcTimelineUpdates(DSH_PTC_RESULT_METHOD, {
    subCallId: "sub-1",
    name: "read_image",
    arguments: { file_path: "/tmp/a.png" },
    isError: false,
    images: [{ attachmentId: PNG_ID, width: 1, height: 1 }],
    file: "/tmp/a.png",
  }, "paseo-session"));
  assert.deepEqual(items.map((item) => item.type), ["tool_call", "plugin"]);
  const row = imageRow(items);
  assert.equal(row.id, "sub-1:image:0");
  assert.deepEqual(row.data, {
    callId: "sub-1",
    tool: "read_image",
    image: { attachmentId: PNG_ID, path: "/tmp/a.png", width: 1, height: 1 },
  });
  const failed = rows(dshPtcTimelineUpdates(DSH_PTC_RESULT_METHOD, {
    subCallId: "sub-1", name: "read_image", isError: true, images: [{ attachmentId: PNG_ID }],
  }, "paseo-session"));
  assert.deepEqual(failed.map((item) => item.type), ["tool_call"]);
});

const imageBlock = {
  type: "image",
  attachment: { attachmentId: PNG_ID, mediaType: "image/png", bytes: 69, width: 1, height: 1 },
};

test("replayed history shows an image after the tool row that returned it", () => {
  const events: DshSessionEvent[] = [
    {
      type: "tool/call", seq: 1,
      data: { callId: "call-1", name: "read_image", arguments: JSON.stringify({ file_path: "a.png" }) },
    },
    {
      type: "tool/result", seq: 2,
      // dsh records beside the result the path it resolved the relative name to.
      data: {
        message: { toolCallId: "call-1", isError: false, content: [{ type: "text", text: "envelope" }, imageBlock] },
        meta: { path: "/private/tmp/a.png" },
      },
    },
    { type: "tool/ptc-dispatch-start", seq: 3, data: { subCallId: "sub-1", name: "read_image", arguments: { file_path: "/tmp/b.png" } } },
    // dsh's settled dispatch repeats the arguments the call was made with.
    {
      type: "tool/ptc-dispatch", seq: 4,
      data: {
        subCallId: "sub-1", name: "read_image", arguments: { file_path: "/tmp/b.png" }, isError: false, content: [imageBlock],
      },
    },
  ];
  const items = dshHistoryTimelineItems("session", events);
  // Each call opens a running row, settles it, and only then shows its image.
  assert.deepEqual(items.map((item) => item.type), [
    "tool_call", "tool_call", "plugin",
    "tool_call", "tool_call", "plugin",
  ]);
  assert.deepEqual(items.map((item) => item.id), [
    "call-1", "call-1", "call-1:image:0",
    "sub-1", "sub-1", "sub-1:image:0",
  ]);
  const images = items.flatMap((item) => item.type === "plugin" ? [dshImageItemDataSchema.parse(item.data).image] : []);
  assert.deepEqual(images, [
    { attachmentId: PNG_ID, path: "/private/tmp/a.png", width: 1, height: 1 },
    { attachmentId: PNG_ID, path: "/tmp/b.png", width: 1, height: 1 },
  ]);
});

test("a replayed call that failed shows no image, as a failed live one does not", () => {
  const events: DshSessionEvent[] = [
    { type: "tool/call", seq: 1, data: { callId: "call-1", name: "read_image", arguments: { file_path: "/tmp/a.png" } } },
    // Whatever a failed result carries beside its error is no image to show.
    { type: "tool/result", seq: 2, data: { message: { toolCallId: "call-1", isError: true, content: [{ type: "text", text: "boom" }, imageBlock] } } },
  ];
  assert.deepEqual(dshHistoryTimelineItems("session", events).map((item) => item.type), ["tool_call", "tool_call"]);
});

test("an image a rewind withdrew is not replayed", () => {
  const events: DshSessionEvent[] = [
    { type: "user/message", seq: 0, data: { id: "user-1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "look" }] } },
    { type: "tool/call", seq: 1, data: { callId: "call-1", name: "read_image", arguments: { file_path: "/tmp/a.png" } } },
    { type: "tool/result", seq: 2, data: { message: { toolCallId: "call-1", isError: false, content: [imageBlock] } } },
    { type: "user/message", seq: 3, surfaceOp: { op: "replace", startSeq: 1, endSeq: 2 }, data: {} },
  ];
  // The prompt stays; the call it was withdrawn for goes with its image.
  assert.deepEqual(dshHistoryTimelineItems("session", events).map((item) => item.type), ["user_message"]);
});

test("the image type is read off the bytes", () => {
  assert.equal(imageMimeType(pngBytes()), "image/png");
  assert.equal(imageMimeType(Buffer.from("GIF89a\x00\x00", "latin1")), "image/gif");
  assert.equal(imageMimeType(Buffer.from("\xff\xd8\xff\xe0 rest", "latin1")), "image/jpeg");
  assert.equal(imageMimeType(Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 ", "latin1")), "image/webp");
  assert.equal(imageMimeType(Buffer.from("RIFF\x00\x00\x00\x00WAVEfmt ", "latin1")), undefined);
  assert.equal(imageMimeType(Buffer.from("<html>")), undefined);
  assert.equal(imageMimeType(Buffer.alloc(0)), undefined);
});

test("the pixel size is read off the image's header, for each type dsh keeps", () => {
  assert.deepEqual(imageSize(pngHeader(1600, 500)), { width: 1600, height: 500 });
  assert.deepEqual(imageSize(gifHeader(120, 80)), { width: 120, height: 80 });
  // A progressive JPEG behind a quantization table and a Huffman table.
  assert.deepEqual(imageSize(jpegHeader(900, 1200, { frame: 0xc2 })), { width: 900, height: 1200 });
  // Fill bytes and a standalone marker before a segment, as encoders also write them.
  assert.deepEqual(imageSize(jpegHeader(1150, 825, { padding: true })), { width: 1150, height: 825 });
  // An extended sequential frame header.
  assert.deepEqual(imageSize(jpegHeader(300, 200, { frame: 0xc1 })), { width: 300, height: 200 });
  for (const [kind, payload] of webpPayloads(640, 400)) {
    assert.deepEqual(imageSize(webpHeader(kind, payload)), { width: 640, height: 400 }, kind);
  }
  // A view into larger bytes is read from where it starts, not where the buffer does.
  const padded = Buffer.concat([Buffer.alloc(3), pngHeader(640, 400)]);
  assert.deepEqual(imageSize(padded.subarray(3)), { width: 640, height: 400 });
});

test("a header that says no size says nothing, not a wrong size", () => {
  // Cut short, before the size or inside the frame header that holds it.
  assert.equal(imageSize(pngHeader(640, 400).subarray(0, 20)), undefined);
  assert.equal(imageSize(gifHeader(120, 80).subarray(0, 9)), undefined);
  assert.equal(imageSize(webpHeader("VP8X", webpPayloads(640, 400)[0][1]).subarray(0, 29)), undefined);
  const jpeg = jpegHeader(900, 1200);
  const frameAt = jpeg.indexOf(Buffer.from([0xff, 0xc0]), 2);
  assert.equal(imageSize(jpeg.subarray(0, frameAt + 5)), undefined);
  // No frame header at all: the scan runs out of segments.
  assert.equal(imageSize(jpeg.subarray(0, frameAt)), undefined);
  // A size of no pixels is not one to lay out by.
  assert.equal(imageSize(pngHeader(0, 400)), undefined);
  assert.equal(imageSize(gifHeader(120, 0)), undefined);
  assert.equal(imageSize(jpegHeader(900, 0)), undefined);
  // A PNG whose first chunk is not its header.
  const notHeader = pngHeader(640, 400);
  notHeader.write("gAMA", 12, "latin1");
  assert.equal(imageSize(notHeader), undefined);
  // Not an image at all.
  assert.equal(imageSize(Buffer.from("<html>")), undefined);
  assert.equal(imageSize(Buffer.alloc(0)), undefined);
});

test("a row's bytes come from dsh's store, and until it has them from the file the tool read", async (t) => {
  const home = temporaryHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  // Nothing kept and nothing left: the row says so, with no bytes to show.
  const missing = await loadDshImage({ attachmentId: PNG_ID, path: join(home, "gone.png") }, home);
  assert.deepEqual(missing, { ok: false, error: "dsh 已不再保留这张图片，读取它的原文件也已不存在", dataUrl: "" });

  // The file the tool read still exists.
  const file = join(home, "a.png");
  writeFileSync(file, pngBytes());
  assert.deepEqual(await loadDshImage({ attachmentId: PNG_ID, path: file }, home), { ok: true, error: null, dataUrl: PNG_URL });

  // dsh's store holds the exact image the model saw, so a file that changed
  // since is not preferred over it.
  storeImage(home, PNG_ID, pngBytes());
  writeFileSync(file, Buffer.concat([pngBytes(), Buffer.from("changed since")]));
  assert.deepEqual(await loadDshImage({ attachmentId: PNG_ID, path: file }, home), { ok: true, error: null, dataUrl: PNG_URL });
  assert.deepEqual(await loadDshImage({ attachmentId: PNG_ID }, home), { ok: true, error: null, dataUrl: PNG_URL });
});

test("a reference only ever yields an image", async (t) => {
  const home = temporaryHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Whatever path a reference names, a file that is not an image stays unserved.
  const key = join(home, "id_ed25519");
  writeFileSync(key, "-----BEGIN OPENSSH PRIVATE KEY-----\nnot an image\n");
  assert.equal((await loadDshImage({ attachmentId: PNG_ID, path: key }, home)).ok, false);
  // The store's own object is held to the same rule.
  storeImage(home, PNG_ID, Buffer.from("-----BEGIN OPENSSH PRIVATE KEY-----\n"));
  assert.equal((await loadDshImage({ attachmentId: PNG_ID }, home)).ok, false);
  // A relative path was resolved against a working directory this side no
  // longer knows, so it is not looked up at all, not even where the daemon runs.
  const cwd = process.cwd();
  mkdirSync(join(home, "cwd"));
  writeFileSync(join(home, "cwd", "a.png"), pngBytes());
  process.chdir(join(home, "cwd"));
  try {
    assert.equal((await loadDshImage({ attachmentId: PNG_ID, path: "a.png" }, home)).ok, false);
  } finally {
    process.chdir(cwd);
  }
});
