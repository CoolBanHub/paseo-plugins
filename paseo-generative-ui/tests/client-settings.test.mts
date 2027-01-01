import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, type GenerativeUiSettings } from "../shared/settings.ts";
import { forgetSettings, loadSettings } from "../client/clientSettings.ts";

type Result = { ok: boolean; error: string | null; settings: GenerativeUiSettings };
type Read = (input: {}) => Promise<Result>;

function readerThatCounts(): { read: Read; reads: () => number } {
  let reads = 0;
  const read: Read = async () => {
    reads += 1;
    return { ok: true, error: null, settings: { ...DEFAULT_SETTINGS, allowCdn: false } };
  };
  return { read, reads: () => reads };
}

test("the settings are read once and shared by every widget", async () => {
  forgetSettings();
  const { read, reads } = readerThatCounts();
  const first = loadSettings(read);
  assert.equal(loadSettings(read), first, "a second ask gets the same read, not another one");
  assert.deepEqual(await first, { ...DEFAULT_SETTINGS, allowCdn: false });
  assert.equal(reads(), 1);

  // The page forgets what was read after a save, and the next widget reads again.
  forgetSettings();
  await loadSettings(read);
  assert.equal(reads(), 2);
});

test("a failed read gives the defaults for now and is not kept", async () => {
  forgetSettings();
  let fail = true;
  let count = 0;
  const read: Read = async () => {
    count += 1;
    if (fail) return { ok: false, error: "守护进程断开", settings: DEFAULT_SETTINGS };
    return { ok: true, error: null, settings: { ...DEFAULT_SETTINGS, confirmFollowUp: false } };
  };
  assert.deepEqual(await loadSettings(read), DEFAULT_SETTINGS);
  fail = false;
  assert.deepEqual(await loadSettings(read), { ...DEFAULT_SETTINGS, confirmFollowUp: false });
  assert.equal(count, 2);

  // A call that throws outright is the same.
  forgetSettings();
  let throwNow = true;
  const throwing: Read = async () => {
    if (throwNow) throw new Error("Request failed");
    return read({});
  };
  assert.deepEqual(await loadSettings(throwing), DEFAULT_SETTINGS);
  throwNow = false;
  assert.deepEqual(await loadSettings(throwing), { ...DEFAULT_SETTINGS, confirmFollowUp: false });
});
