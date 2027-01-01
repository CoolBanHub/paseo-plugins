import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";
import { generativeUiDataDirectory } from "../server/paths.ts";
import { readSettings, writeSettings } from "../server/settings-store.ts";

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "paseo-generative-ui-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("the data directory sits under PASEO_HOME, or the default home", () => {
  const previous = process.env.PASEO_HOME;
  try {
    delete process.env.PASEO_HOME;
    const fromHome = generativeUiDataDirectory();
    assert.ok(fromHome.endsWith(join(".paseo", "plugin-data", "generative-ui")), fromHome);
    process.env.PASEO_HOME = "/tmp/paseo-home-for-test";
    assert.equal(generativeUiDataDirectory(), join("/tmp/paseo-home-for-test", "plugin-data", "generative-ui"));
    process.env.PASEO_HOME = "  ";
    assert.equal(generativeUiDataDirectory(), fromHome, "a blank home is no home");
    assert.equal(generativeUiDataDirectory("/explicit"), "/explicit");
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  }
});

test("nothing stored reads as the defaults, all on", async () => {
  await withDirectory(async (directory) => {
    assert.deepEqual(readSettings(directory), DEFAULT_SETTINGS);
    assert.deepEqual(DEFAULT_SETTINGS, { injectPrompt: true, allowCdn: true, confirmFollowUp: true });
  });
});

test("the switches round-trip through one file", async () => {
  await withDirectory(async (directory) => {
    const stored = await writeSettings({ injectPrompt: false, allowCdn: true, confirmFollowUp: false }, directory);
    assert.deepEqual(stored, { injectPrompt: false, allowCdn: true, confirmFollowUp: false });
    assert.deepEqual(readSettings(directory), stored);

    const file = JSON.parse(await readFile(join(directory, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.equal(file.version, 1);
    assert.deepEqual(file.injectPrompt, false);
  });
});

test("a damaged or foreign file reads as the defaults, switch by switch", async () => {
  await withDirectory(async (directory) => {
    await writeSettings(DEFAULT_SETTINGS, directory);
    const path = join(directory, "settings.json");

    await writeFile(path, "{not json", "utf8");
    assert.deepEqual(readSettings(directory), DEFAULT_SETTINGS);

    // A switch that is not there or not a switch keeps its default; a real one is kept.
    await writeFile(path, JSON.stringify({ version: 1, injectPrompt: false, allowCdn: "no", confirmFollowUp: 0, other: true }), "utf8");
    assert.deepEqual(readSettings(directory), { injectPrompt: false, allowCdn: true, confirmFollowUp: true });

    await writeFile(path, "[1, 2]", "utf8");
    assert.deepEqual(readSettings(directory), DEFAULT_SETTINGS);
  });
});
