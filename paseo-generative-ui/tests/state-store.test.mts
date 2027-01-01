import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_STATE_BYTES } from "../shared/protocol.ts";
import { normalizedState, readWidgetState, serializedState, stateBytes, writeWidgetState } from "../server/state-store.ts";

const KEPT = 300;

function key(index: number): string {
  return index.toString(16).padStart(16, "0");
}

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "paseo-generative-ui-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("a widget that never saved reads as null, even with no file at all", async () => {
  await withDirectory(async (directory) => {
    assert.equal(readWidgetState(key(1), directory), null);
    await writeWidgetState(key(2), { model: { a: 1 } }, directory);
    assert.equal(readWidgetState(key(1), directory), null);
  });
});

test("a saved state is read back, with missing halves as null and the time it was saved", async () => {
  await withDirectory(async (directory) => {
    const before = Date.now();
    const stored = await writeWidgetState(key(1), { model: { count: 3 } }, directory);
    assert.deepEqual(stored, { model: { count: 3 }, view: null, savedAt: stored.savedAt });
    assert.ok(stored.savedAt >= before && stored.savedAt <= Date.now());
    assert.deepEqual(readWidgetState(key(1), directory), stored);

    // A new save replaces the old one whole.
    const next = await writeWidgetState(key(1), { view: ["compact"] }, directory);
    assert.deepEqual(readWidgetState(key(1), directory), { model: null, view: ["compact"], savedAt: next.savedAt });
  });
});

test("a state past the limit is refused, and nothing is written", async () => {
  await withDirectory(async (directory) => {
    await writeWidgetState(key(1), { model: "kept" }, directory);
    await assert.rejects(writeWidgetState(key(2), { model: "x".repeat(MAX_STATE_BYTES) }, directory), /太大/);
    assert.deepEqual(readWidgetState(key(1), directory)?.model, "kept");
    assert.equal(readWidgetState(key(2), directory), null);
  });
});

test("a damaged file reads as no states, and the next write starts it over", async () => {
  await withDirectory(async (directory) => {
    await writeWidgetState(key(1), { model: "gone" }, directory);
    const path = join(directory, "widget-states.json");

    await writeFile(path, "{not json", "utf8");
    assert.equal(readWidgetState(key(1), directory), null);

    await writeWidgetState(key(2), { model: "fresh" }, directory);
    assert.equal(readWidgetState(key(1), directory), null);
    assert.equal(readWidgetState(key(2), directory)?.model, "fresh");
  });
});

test("entries with an odd key or shape are dropped on read", async () => {
  await withDirectory(async (directory) => {
    await writeFile(
      join(directory, "widget-states.json"),
      JSON.stringify({
        version: 1,
        widgets: {
          "not-a-key": { model: 1, view: null, savedAt: 1 },
          [key(1)]: { model: 1, view: null, savedAt: "yesterday" },
          [key(2)]: [1, 2],
          [key(3)]: { model: { ok: true }, savedAt: 5 },
          [key(4)]: { view: "only", savedAt: 6 },
        },
      }),
      "utf8",
    );
    assert.equal(readWidgetState("not-a-key", directory), null);
    assert.equal(readWidgetState(key(1), directory), null);
    assert.equal(readWidgetState(key(2), directory), null);
    assert.deepEqual(readWidgetState(key(3), directory), { model: { ok: true }, view: null, savedAt: 5 });
    assert.deepEqual(readWidgetState(key(4), directory), { model: null, view: "only", savedAt: 6 });
  });
});

test("no more than the kept number of widgets are stored, the oldest going first", async () => {
  await withDirectory(async (directory) => {
    for (let index = 1; index <= KEPT + 5; index += 1) {
      await writeWidgetState(key(index), { model: index }, directory);
    }
    const file = JSON.parse(await readFile(join(directory, "widget-states.json"), "utf8")) as { widgets: Record<string, unknown> };
    assert.equal(Object.keys(file.widgets).length, KEPT);
    for (let index = 1; index <= 5; index += 1) assert.equal(readWidgetState(key(index), directory), null, `widget ${index} has gone`);
    for (let index = 6; index <= KEPT + 5; index += 1) assert.equal(readWidgetState(key(index), directory)?.model, index);
  });
});

test("a state is measured as what is stored, in bytes", () => {
  assert.equal(serializedState({}), '{"model":null,"view":null}');
  assert.equal(stateBytes({ model: "界" }), Buffer.byteLength('{"model":"界","view":null}'));
  assert.deepEqual(normalizedState({ view: 0 }), { model: null, view: 0 });
});
