import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { DshImageLoadResult, DshImageRef } from "../shared/dsh-images.ts";
import { imageMimeType } from "./image-bytes.ts";
import { dshHomePath } from "./probe-cleanup.ts";

/**
 * The bytes behind an image row. dsh keeps every image a tool returned in a
 * content-addressed store under its home, which is what a row's reference
 * names. The file the tool read stands in for as long as it exists: it is
 * what a row falls back to should dsh stop keeping the image, or file its
 * store differently than this plugin expects.
 */

/** dsh normalizes what it stores far below this; a larger file is not one of its images. */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

/** Where dsh keeps the image a reference names: `objects/<first two hex digits>/<digest>` under its attachment root. */
export function dshImageObjectPath(attachmentId: string, home: string = dshHomePath()): string {
  const digest = attachmentId.slice("sha256:".length);
  return join(home, "attachments", "v1", "objects", digest.slice(0, 2), digest);
}

/** The file as a data URL, when it is an image this side can name; undefined for anything else. */
async function readImage(file: string): Promise<string | undefined> {
  try {
    const stats = await stat(file);
    if (!stats.isFile() || stats.size === 0 || stats.size > MAX_IMAGE_BYTES) return undefined;
    const bytes = await readFile(file);
    const mimeType = imageMimeType(bytes);
    return mimeType ? `data:${mimeType};base64,${bytes.toString("base64")}` : undefined;
  } catch {
    // Gone or unreadable: nothing here for this row.
    return undefined;
  }
}

/**
 * The bytes of one image a tool returned, as the data URL its row shows.
 * Only bytes that parse as an image are served, so a reference is no way to
 * read some other file off the daemon's disk.
 */
export async function loadDshImage(
  ref: DshImageRef,
  home: string = dshHomePath(),
): Promise<DshImageLoadResult> {
  const sources = [dshImageObjectPath(ref.attachmentId, home)];
  // A relative path was resolved against a working directory this side no longer knows.
  if (ref.path && isAbsolute(ref.path)) sources.push(ref.path);
  for (const source of sources) {
    const dataUrl = await readImage(source);
    if (dataUrl) return { ok: true, error: null, dataUrl };
  }
  return { ok: false, error: "dsh 已不再保留这张图片，读取它的原文件也已不存在", dataUrl: "" };
}
