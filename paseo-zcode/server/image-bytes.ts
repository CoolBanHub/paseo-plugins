/**
 * What an image's encoded bytes say about it: which image type they are, and
 * the pixel size they declare. Both are read off the leading bytes of the
 * types ZCode keeps — PNG, JPEG, GIF and WebP — and nothing is decoded, so a
 * row can be laid out to its image before the image has loaded.
 */

/** The image type of encoded bytes, by their signature; undefined for anything that is not one. */
export function imageMimeType(bytes: Uint8Array): string | undefined {
  const head = Buffer.from(bytes.subarray(0, 12)).toString("latin1");
  if (head.startsWith("\x89PNG")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

/** A size to lay out by: whole pixels, and not none. */
function sized(width: number, height: number): { width: number; height: number } | undefined {
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** The pixel size a JPEG declares, read from its first frame header past whatever segments precede it. */
function jpegSize(bytes: Buffer): { width: number; height: number } | undefined {
  // Past the start-of-image marker every segment is a marker and a length, except the
  // standalone ones, which have no length of their own.
  const standalone = new Set([0x01, 0xd8, 0xd9, ...Array.from({ length: 8 }, (_, index) => 0xd0 + index)]);
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at] !== 0xff) return undefined;
    // Any number of fill bytes may stand before the marker itself.
    while (bytes[at + 1] === 0xff) at += 1;
    if (at + 4 > bytes.length) return undefined;
    const marker = bytes[at + 1];
    if (standalone.has(marker)) {
      at += 2;
      continue;
    }
    // A frame header (SOF0–SOF15, bar the three that are not frame headers) holds the height
    // and the width behind its precision byte.
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) {
      if (at + 9 > bytes.length) return undefined;
      return sized(bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5));
    }
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2) return undefined;
    at += 2 + length;
  }
  return undefined;
}

/** The pixel size a WebP declares, which each of its three chunk layouts keeps in its own place. */
function webpSize(bytes: Buffer): { width: number; height: number } | undefined {
  const kind = bytes.toString("ascii", 12, 16);
  if (kind === "VP8X") {
    // The canvas is kept one short of its size, in three bytes each.
    return bytes.length >= 30 ? sized(1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)) : undefined;
  }
  if (kind === "VP8L") {
    // One signature byte, then fourteen bits of width and fourteen of height, each one short.
    if (bytes.length < 25) return undefined;
    const bits = bytes.readUInt32LE(21);
    return sized(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
  }
  if (kind === "VP8 ") {
    // Past the three-byte frame tag and the three-byte start code: fourteen bits of width,
    // then fourteen of height.
    return bytes.length >= 30 ? sized(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff) : undefined;
  }
  return undefined;
}

/**
 * The pixel size an image declares in its header; undefined when the header
 * does not say, or is not one of the types this side names.
 */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    switch (imageMimeType(buffer)) {
      case "image/png":
        // The first chunk is always the header, whose size is the first thing it says.
        return buffer.length >= 24 && buffer.toString("ascii", 12, 16) === "IHDR"
          ? sized(buffer.readUInt32BE(16), buffer.readUInt32BE(20))
          : undefined;
      case "image/jpeg":
        return jpegSize(buffer);
      case "image/gif":
        // The logical screen's size, two bytes each.
        return buffer.length >= 10 ? sized(buffer.readUInt16LE(6), buffer.readUInt16LE(8)) : undefined;
      case "image/webp":
        return webpSize(buffer);
      default:
        return undefined;
    }
  } catch {
    // A header that ends before its size does: there is none to read.
    return undefined;
  }
}
