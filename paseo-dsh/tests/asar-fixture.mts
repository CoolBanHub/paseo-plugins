import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * A file of an asar fixture: its content, a link to another entry, or an
 * unpacked file kept beside the archive.
 */
export interface AsarFixtureEntry {
  content?: string;
  link?: string;
  unpacked?: boolean;
}

interface AsarFixtureDirectory {
  files: Record<string, AsarFixtureNode>;
}

// Only a directory carries files; a file, a link and an unpacked file are
// told apart by the fields they do carry.
type AsarFixtureNode =
  | { size: number; offset: string }
  | { size: number; unpacked: true }
  | { link: string }
  | AsarFixtureDirectory;

/** The file map of the directory at `segments` from the root, created as needed. */
function directoryAt(root: AsarFixtureDirectory, segments: string[]): Record<string, AsarFixtureNode> {
  let dir = root;
  for (const segment of segments) {
    dir = (dir.files[segment] ??= { files: {} }) as AsarFixtureDirectory;
  }
  return dir.files;
}

/**
 * Write an asar archive the way Electron packs one: a JSON index of the
 * entries, then their contents, each indexed by its offset from there.
 */
export function writeAsar(archive: string, entries: Record<string, AsarFixtureEntry | string>): void {
  const tree: AsarFixtureDirectory = { files: {} };
  const data: Buffer[] = [];
  let offset = 0;
  for (const [path, spec] of Object.entries(entries)) {
    const entry = typeof spec === "string" ? { content: spec } : spec;
    const segments = path.split("/");
    const files = directoryAt(tree, segments.slice(0, -1));
    const name = segments.at(-1)!;
    if (entry.link !== undefined) {
      files[name] = { link: entry.link };
      continue;
    }
    const bytes = Buffer.from(entry.content ?? "");
    if (entry.unpacked) {
      const beside = `${archive}.unpacked/${path}`;
      mkdirSync(dirname(beside), { recursive: true });
      writeFileSync(beside, bytes);
      files[name] = { size: bytes.length, unpacked: true };
      continue;
    }
    files[name] = { size: bytes.length, offset: String(offset) };
    data.push(bytes);
    offset += bytes.length;
  }
  const json = Buffer.from(JSON.stringify(tree));
  // Two pickles lead, each a payload behind its own four-byte size: the
  // first carries the size of the second, the second the JSON index, padded
  // to four bytes behind its own length. The files follow.
  const index = Buffer.alloc(4 + Math.ceil(json.length / 4) * 4);
  index.writeUInt32LE(json.length, 0);
  json.copy(index, 4);
  const lead = Buffer.alloc(12);
  lead.writeUInt32LE(4, 0);
  lead.writeUInt32LE(4 + index.length, 4);
  lead.writeUInt32LE(index.length, 8);
  mkdirSync(dirname(archive), { recursive: true });
  writeFileSync(archive, Buffer.concat([lead, index, ...data]));
}
