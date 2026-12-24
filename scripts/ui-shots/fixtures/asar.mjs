import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Writes an asar archive the way Electron packs one: a JSON index of the entries, then their contents, each indexed by
 * its offset from there.
 *
 * What a fixture puts there is read by the plugin under test from inside the Electron host, whose fs reads a path into
 * a real archive and nothing else — a folder merely named `app.asar` is not one to it. The layout is the dsh plugin's
 * `tests/asar-fixture.mts`, which is checked there against `@electron/asar`.
 *
 *   writeAsar(archive, { "some/package/package.json": "{ … }", … })
 */
export function writeAsar(archive, entries) {
  const tree = { files: {} };
  /** The file map of the folder at `segments` from the root, made as needed. */
  const folderAt = (segments) => {
    let folder = tree;
    for (const segment of segments) {
      folder.files[segment] ??= { files: {} };
      folder = folder.files[segment];
    }
    return folder.files;
  };
  const data = [];
  let offset = 0;
  for (const [path, content] of Object.entries(entries)) {
    const segments = path.split("/");
    const bytes = Buffer.from(content);
    folderAt(segments.slice(0, -1))[segments.at(-1)] = { size: bytes.length, offset: String(offset) };
    data.push(bytes);
    offset += bytes.length;
  }
  const json = Buffer.from(JSON.stringify(tree));
  // Two pickles lead, each a payload behind its own four-byte size: the first carries the size of the second, the second
  // the JSON index, padded to four bytes behind its own length. The files follow.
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
