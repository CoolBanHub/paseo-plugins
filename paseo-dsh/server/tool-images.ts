import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import {
  DSH_IMAGE_ITEM_KIND,
  DSH_IMAGE_ITEM_VERSION,
  DSH_PLUGIN_ID,
} from "../shared/dsh-images.ts";
import { imageMimeType, imageSize } from "./image-bytes.ts";

/**
 * The images a dsh tool returned, and the timeline rows that show them.
 *
 * dsh reports a tool's images in three places, none of which Paseo's tool
 * rows can hold: inline as base64 on the ACP wire, and as durable attachment
 * references in the events this plugin mirrors out of dsh and in its session
 * log. Each is read into the same reference here, so a live row and a
 * replayed one name an image the same way, and each comes with the image's
 * pixel size, which reserves the row's box before the image has loaded.
 */

/** One image: dsh's reference to it, and the pixel size its bytes declare where they were read. */
export interface DshToolImage {
  attachmentId: string;
  width?: number;
  height?: number;
}

const ATTACHMENT_ID = /^sha256:[a-f0-9]{64}$/;
/** Rows enough for any tool result; a tool that returns more is not one to unfold in a timeline. */
const MAX_IMAGES = 20;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** dsh's positive pixel counts only: anything else is not a size to lay out by. */
function dimension(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** One image reference as a vendor notification carries it; undefined when malformed. */
export function parseToolImage(value: unknown): DshToolImage | undefined {
  const image = object(value);
  if (!image || typeof image.attachmentId !== "string" || !ATTACHMENT_ID.test(image.attachmentId)) return undefined;
  const width = dimension(image.width);
  const height = dimension(image.height);
  return {
    attachmentId: image.attachmentId,
    ...(width !== undefined && height !== undefined ? { width, height } : {}),
  };
}

/** The `images` of a vendor notification, without the malformed entries. */
export function parseToolImages(value: unknown): DshToolImage[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_IMAGES)
    .map(parseToolImage)
    .filter((image): image is DshToolImage => image !== undefined);
}

/**
 * The images in a dsh content array, as dsh writes them into its events and
 * its session log: an image block names its durable attachment and carries
 * no bytes.
 */
export function imagesInDshContent(content: unknown): DshToolImage[] {
  if (!Array.isArray(content)) return [];
  const images: DshToolImage[] = [];
  for (const block of content) {
    if (object(block)?.type !== "image") continue;
    const image = parseToolImage(object(object(block)?.attachment));
    if (image) images.push(image);
    if (images.length >= MAX_IMAGES) break;
  }
  return images;
}

/**
 * The images in an ACP tool call's `content`. dsh's bridge sends each one
 * inline as base64 and names no attachment, so the digest of those bytes
 * stands in for dsh's reference: the store is content-addressed by it. The
 * size is read off the same bytes, since nothing else on this path says it,
 * and reserves the row's box before the image is ever fetched.
 */
export function imagesInAcpContent(content: unknown): DshToolImage[] {
  if (!Array.isArray(content)) return [];
  const images: DshToolImage[] = [];
  for (const block of content) {
    const outer = object(block);
    const inner = object(outer?.content);
    if (outer?.type !== "content" || inner?.type !== "image" || typeof inner.data !== "string") continue;
    const bytes = Buffer.from(inner.data, "base64");
    // dsh keeps PNG, JPEG, GIF and WebP only; bytes that are none of them are no image to show.
    if (!imageMimeType(bytes)) continue;
    images.push({ attachmentId: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, ...imageSize(bytes) });
    if (images.length >= MAX_IMAGES) break;
  }
  return images;
}

/**
 * The file a tool call read its images from, as an absolute path. dsh
 * resolves a relative one against the session's working directory; without
 * that directory the file cannot be found again, so none is named.
 */
export function toolSourceFile(
  args: Record<string, unknown> | undefined,
  cwd: string | undefined,
): string | undefined {
  const file = args?.file_path ?? args?.path;
  if (typeof file !== "string" || !file) return undefined;
  if (isAbsolute(file)) return file;
  return cwd ? resolve(cwd, file) : undefined;
}

/**
 * The file a replayed call read: the path dsh itself resolved it to, which
 * it records beside the result (`meta.path`), else an absolute argument. A
 * replay has no working directory to resolve a relative argument against.
 */
export function replayedSourceFile(
  event: Record<string, unknown>,
  args: Record<string, unknown> | undefined,
): string | undefined {
  const recorded = object(event.meta)?.path;
  return typeof recorded === "string" && recorded ? recorded : toolSourceFile(args, undefined);
}

/** The rows that show a tool call's images, in the order dsh returned them. */
export function dshImageItems(
  callId: string,
  tool: string,
  file: string | undefined,
  images: readonly DshToolImage[] | undefined,
): ProviderTimelineItem[] {
  if (!images?.length) return [];
  // A path the daemon could not find again is left out rather than shown.
  const path = file && isAbsolute(file) ? file : undefined;
  return images.map((image, index): ProviderTimelineItem => ({
    type: "plugin",
    id: `${callId}:image:${index}`,
    pluginId: DSH_PLUGIN_ID,
    kind: DSH_IMAGE_ITEM_KIND,
    version: DSH_IMAGE_ITEM_VERSION,
    data: {
      callId,
      tool,
      image: {
        attachmentId: image.attachmentId,
        ...(path ? { path } : {}),
        ...(image.width !== undefined && image.height !== undefined ? { width: image.width, height: image.height } : {}),
      },
    },
  }));
}
