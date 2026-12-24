import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUsageSwitches, writeUsageSwitches } from "../server/settings-store.ts";

/** A settings file is read for every session opened, so where it is kept is all a test needs. */
async function withDirectory(fn: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "token-usage-settings-"));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("both providers are switched on until the file says otherwise", async () => {
  await withDirectory(async (directory) => {
    assert.deepEqual(readUsageSwitches(directory), { claude: true, codex: true });
    await writeUsageSwitches({ claude: false, codex: true }, directory);
    assert.deepEqual(readUsageSwitches(directory), { claude: false, codex: true });
    await writeUsageSwitches({ claude: false, codex: false }, directory);
    assert.deepEqual(readUsageSwitches(directory), { claude: false, codex: false });
  });
});

test("the file holds the switches and nothing else, and is read by its owner alone", async () => {
  await withDirectory(async (directory) => {
    await writeUsageSwitches({ claude: true, codex: false }, directory);
    const path = join(directory, "settings.json");
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { version: 1, claude: true, codex: false });
    if (process.platform !== "win32") {
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    }
  });
});

test("a file that cannot be read, or says something else, leaves both switched on", async () => {
  await withDirectory(async (directory) => {
    writeFileSync(join(directory, "settings.json"), "not json");
    assert.deepEqual(readUsageSwitches(directory), { claude: true, codex: true });
    writeFileSync(join(directory, "settings.json"), JSON.stringify({ version: 1, claude: "no", codex: null }));
    assert.deepEqual(readUsageSwitches(directory), { claude: true, codex: true });
    writeFileSync(join(directory, "settings.json"), JSON.stringify([true, false]));
    assert.deepEqual(readUsageSwitches(directory), { claude: true, codex: true });
    assert.ok(existsSync(join(directory, "settings.json")));
  });
});
