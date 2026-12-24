import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asarFileOf, dshFileExists, readDshFile } from "../server/dsh-files.ts";
import { writeAsar } from "./asar-fixture.mts";

const home = mkdtempSync(join(tmpdir(), "dsh-files-test-"));
test.after(() => rmSync(home, { recursive: true, force: true }));

const archiveOf = (name: string) => join(home, name, "Contents", "Resources", "app.asar");
const dshBin = join("dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");

test("a path is split into an archive and its entry only where it runs into one", () => {
  assert.deepEqual(asarFileOf(join("/A.app", "Contents", "Resources", "app.asar", dshBin)), {
    archive: join("/A.app", "Contents", "Resources", "app.asar"),
    entry: dshBin,
  });
  // The archive itself, what was unpacked from it, and a plain file are not
  // paths into an archive.
  assert.equal(asarFileOf(join("/A.app", "Contents", "Resources", "app.asar")), undefined);
  assert.equal(asarFileOf(join("/A.app", "Contents", "Resources", "app.asar.unpacked", "x.node")), undefined);
  assert.equal(asarFileOf(join(home, "lib", "bin.js")), undefined);
});

test("a file is read from disk as it is, and out of the archive its path runs into", () => {
  const archive = archiveOf("App.app");
  writeAsar(archive, {
    [dshBin]: "// the app's dsh\n",
    "dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml": "# standard\n",
    "dsh/empty.js": "",
  });
  const inside = (entry: string) => join(archive, entry);

  assert.equal(
    readDshFile(inside("dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml"))?.toString(),
    "# standard\n",
  );
  assert.equal(dshFileExists(inside(dshBin)), true);
  assert.equal(dshFileExists(inside("dsh/empty.js")), true, "an empty file is a file");

  // A directory, a missing entry and a missing archive are all no file.
  assert.equal(dshFileExists(inside("dsh/node_modules/@deepseek-ai")), false);
  assert.equal(dshFileExists(inside("dsh/node_modules/@deepseek-ai/dsh/lib/missing.js")), false);
  assert.equal(dshFileExists(inside("dsh/node_modules/@deepseek-ai/dsh-tool-cordis/package.json")), false);
  assert.equal(readDshFile(join(archiveOf("Missing.app"), "dsh")), undefined);

  // Outside an archive the file is read as `fs` would.
  assert.equal(readDshFile(join(home, "missing.txt")), undefined);
  writeFileSync(join(home, "on-disk.txt"), "disk");
  assert.equal(readDshFile(join(home, "on-disk.txt"))?.toString(), "disk");
});

test("an unpacked file is read from beside the archive and a link from its target", () => {
  const archive = archiveOf("Links.app");
  const real = "dsh/node_modules/@deepseek-ai/dsh/node_modules/real/package.json";
  writeAsar(archive, {
    [real]: '{"real":true}',
    "dsh/node_modules/@deepseek-ai/linked/package.json": { link: real },
    "dsh/a": { link: "dsh/b" },
    "dsh/b": { link: "dsh/a" },
    "dsh/node_modules/native/system.node": { content: "native", unpacked: true },
    "dsh/dangling": { link: "dsh/nowhere" },
  });
  const read = (entry: string) => readDshFile(join(archive, entry))?.toString();

  assert.equal(read(real), '{"real":true}');
  assert.equal(read("dsh/node_modules/@deepseek-ai/linked/package.json"), '{"real":true}');
  assert.equal(read("dsh/node_modules/native/system.node"), "native");
  // A link loop and a dangling link are no file, not a hang or an error.
  assert.equal(read("dsh/a"), undefined);
  assert.equal(read("dsh/dangling"), undefined);
});

test("an archive rewritten is read again, and one that is not an archive reads as no file", () => {
  const archive = archiveOf("Rewritten.app");
  const entry = join(archive, dshBin);
  writeAsar(archive, { [dshBin]: "first" });
  assert.equal(readDshFile(entry)?.toString(), "first");

  // The index is cached by the archive's stamp; a new stamp is a new archive.
  const stamp = new Date(Date.now() - 10_000);
  utimesSync(archive, stamp, stamp);
  assert.equal(readDshFile(entry)?.toString(), "first", "the cached index still serves the unchanged archive");

  writeAsar(archive, { [dshBin]: "second" });
  utimesSync(archive, new Date(), new Date());
  assert.equal(readDshFile(entry)?.toString(), "second");

  writeFileSync(archive, "not an archive at all");
  assert.equal(readDshFile(entry), undefined);
  writeFileSync(archive, "");
  assert.equal(dshFileExists(entry), false);
});

test("a path into an archive that fs reads itself is read through fs", () => {
  // A daemon on Electron patches `fs` to read into an archive, and will not
  // let the archive be opened as the file it is. A folder that is merely
  // named like an archive behaves the same way from here: `fs` reads the
  // path and there is no archive to parse.
  const folder = join(archiveOf("Folder.app"), dshBin);
  mkdirSync(dirname(folder), { recursive: true });
  writeFileSync(folder, "// read by fs\n");

  assert.equal(readDshFile(folder)?.toString(), "// read by fs\n");
  assert.equal(dshFileExists(folder), true);
  assert.equal(dshFileExists(join(archiveOf("Folder.app"), "dsh", "missing.js")), false);
});

// The stand-ins follow the format as it is written out here; the app's own
// archive is the one that matters.
const installedApp = "/Applications/DeepSeek Harness.app";
const noAppHere = !existsSync(installedApp) ? "this machine has no DeepSeek Harness app" : false;

test("the installed app's archive is read like any other", { skip: noAppHere }, () => {
  const archive = join(installedApp, "Contents", "Resources", "app.asar");
  assert.equal(dshFileExists(join(archive, dshBin)), true);
  const preset = readDshFile(
    join(archive, "dsh", "node_modules", "@deepseek-ai", "dsh-web-app", "presets", "standard.patch.yml"),
  )?.toString();
  assert.match(preset ?? "", /- id: preset-standard/);
});
