import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";

/**
 * Files of the dsh package tree, wherever the dsh in use keeps them. An npm
 * install keeps them on disk. The DeepSeek Harness desktop app keeps them
 * inside its `app.asar`, an Electron archive. The plugin runs under either
 * runtime, and the two read an archive from opposite sides: Electron patches
 * `fs` to read a path into one itself, and will not let the archive be
 * opened as the file it is; Node reads no path into one, and opens the
 * archive like any file. A path into an archive is therefore tried through
 * `fs` first, and read from the archive's own index second.
 */

interface AsarNode {
  size?: number;
  offset?: string;
  unpacked?: boolean;
  link?: string;
  files?: Record<string, AsarNode>;
}

/** An archive's file index, and where in the archive the file data starts. */
interface AsarHeader {
  tree: AsarNode;
  dataOffset: number;
}

const ARCHIVE_SUFFIX = ".asar";
// A few MB of index covers tens of thousands of entries; more is not an index.
const HEADER_MAX_BYTES = 64 * 1024 * 1024;
// Symlink chains an archive may hold before a link is taken to loop.
const LINK_HOPS = 40;

const headers = new Map<string, { mtimeMs: number; size: number; header: AsarHeader }>();

/** Split a path that runs into an asar archive into the archive and the file's path within it. */
export function asarFileOf(path: string): { archive: string; entry: string } | undefined {
  const index = path.lastIndexOf(`${ARCHIVE_SUFFIX}/`);
  if (index < 0) return undefined;
  return {
    archive: path.slice(0, index + ARCHIVE_SUFFIX.length),
    entry: path.slice(index + ARCHIVE_SUFFIX.length + 1),
  };
}

function headerOf(archive: string): AsarHeader {
  const stats = statSync(archive);
  const cached = headers.get(archive);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.header;
  const fd = openSync(archive, "r");
  try {
    const lead = Buffer.alloc(16);
    if ((readSync(fd, lead, 0, lead.length, 0) ?? 0) < lead.length) throw new Error("asar: truncated header");
    // Two pickles lead: `[u32 4][u32 headerSize]`, then the header pickle's
    // `[u32 payloadSize][u32 jsonLength]` and its JSON index. The files follow.
    const headerSize = lead.readUInt32LE(4);
    const jsonLength = lead.readUInt32LE(12);
    if (jsonLength > headerSize || jsonLength > HEADER_MAX_BYTES) throw new Error("asar: malformed header");
    const json = Buffer.alloc(jsonLength);
    if ((readSync(fd, json, 0, jsonLength, 16) ?? 0) < jsonLength) throw new Error("asar: truncated header");
    const header = { tree: JSON.parse(json.toString("utf8")) as AsarNode, dataOffset: 8 + headerSize };
    headers.set(archive, { mtimeMs: stats.mtimeMs, size: stats.size, header });
    return header;
  } finally {
    closeSync(fd);
  }
}

function nodeAt(tree: AsarNode, entry: string): AsarNode | undefined {
  let node: AsarNode | undefined = tree;
  for (const segment of entry.split("/")) {
    if (segment === "") continue;
    node = node.files?.[segment];
    if (!node) return undefined;
  }
  return node;
}

function bytesOf(archive: string, node: AsarNode, entry: string, dataOffset: number): Buffer | undefined {
  // What Electron cannot load from an archive is unpacked beside it.
  if (node.unpacked) return readFileSync(`${archive}.unpacked/${entry}`);
  if (node.size === undefined || node.offset === undefined) return undefined;
  const data = Buffer.alloc(node.size);
  if (node.size === 0) return data;
  const fd = openSync(archive, "r");
  try {
    const read = readSync(fd, data, 0, node.size, dataOffset + Number(node.offset)) ?? 0;
    return read === node.size ? data : undefined;
  } finally {
    closeSync(fd);
  }
}

/** The bytes of an entry, found through the archive's own index. */
function readInArchive(archive: string, entry: string): Buffer | undefined {
  const { tree, dataOffset } = headerOf(archive);
  let current = entry;
  // A link names its target by that target's own path in the archive.
  for (let hops = 0; hops < LINK_HOPS; hops++) {
    const node = nodeAt(tree, current);
    if (!node) return undefined;
    if (node.link === undefined) return bytesOf(archive, node, current, dataOffset);
    current = node.link;
  }
  return undefined;
}

/**
 * The bytes of a file, from disk or out of the asar archive its path runs
 * into; undefined when there is no such file to read.
 */
export function readDshFile(path: string): Buffer | undefined {
  try {
    const asar = asarFileOf(path);
    if (!asar) return readFileSync(path);
    try {
      return readFileSync(path);
    } catch {
      // Not a path this runtime's `fs` reads into the archive: a daemon on
      // Node, or no such entry in it.
      return readInArchive(asar.archive, asar.entry);
    }
  } catch {
    // Missing, unreadable or malformed: nothing to read.
    return undefined;
  }
}

/** Whether a file is there to read, on disk or inside an asar archive. */
export function dshFileExists(path: string): boolean {
  return readDshFile(path) !== undefined;
}
