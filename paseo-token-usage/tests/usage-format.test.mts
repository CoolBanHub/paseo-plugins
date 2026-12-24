import test from "node:test";
import assert from "node:assert/strict";
import {
  decodeTokPerSec,
  formatTokenCount,
  formatTokPerSec,
  isTokenUsageProvider,
  tokenUsageItemDataSchema,
  tokenUsageMessage,
  usageItemId,
  usageRecordSchema,
} from "../shared/usage.ts";

test("counts are written the way ZCode's and dsh's rows write them", () => {
  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(999), "999");
  assert.equal(formatTokenCount(1000), "1k");
  assert.equal(formatTokenCount(1200), "1.2k");
  assert.equal(formatTokenCount(45678), "45.7k");
  assert.equal(formatTokenCount(100_000), "100k");
});

test("speed is output over generation time, and only where that says something", () => {
  assert.equal(decodeTokPerSec(100, 1000), 100);
  assert.equal(decodeTokPerSec(45, 1500), 30);
  assert.equal(formatTokPerSec(100), "100 tok/s");
  assert.equal(formatTokPerSec(6.66), "6.7 tok/s");
  // A window too short to read a rate from.
  assert.equal(decodeTokPerSec(500, 50), undefined);
  assert.equal(decodeTokPerSec(100, 0), undefined);
  // A burst that only looks like generation: past the ceiling, and not reported.
  assert.equal(decodeTokPerSec(5000, 200), undefined);
  assert.equal(decodeTokPerSec(0, 1000), undefined);
  assert.equal(decodeTokPerSec(undefined, 1000), undefined);
  assert.equal(decodeTokPerSec(100, undefined), undefined);
});

test("the row's text names what was counted and leaves out what was not", () => {
  assert.equal(
    tokenUsageMessage({ provider: "claude", input: 1200, cacheRead: 45_000, cacheWrite: 0, output: 100, decodeMs: 1000 }),
    "Token 用量：输入 1.2k · 缓存读 45k · 输出 100 · 速度 100 tok/s",
  );
  assert.equal(
    tokenUsageMessage({ provider: "claude", input: 1000, cacheRead: 800, cacheWrite: 10, output: 50, decodeMs: 1000 }),
    "Token 用量：输入 1k · 缓存读 800 · 缓存写 10 · 输出 50 · 速度 50 tok/s",
  );
  // Codex tells thinking apart; a burst too fast to be generation has no speed.
  assert.equal(
    tokenUsageMessage({ provider: "codex", input: 1000, cacheRead: 12_000, cacheWrite: 0, output: 900, reasoning: 600, decodeMs: 40 }),
    "Token 用量：输入 1k · 缓存读 12k · 输出 900 · 推理 600",
  );
  assert.equal(tokenUsageMessage({ provider: "codex", output: 5 }), "Token 用量：输出 5");
  assert.equal(tokenUsageMessage({ provider: "codex" }), "Token 用量");
});

test("a record names a provider, an agent and itself", () => {
  assert.ok(isTokenUsageProvider("claude"));
  assert.ok(isTokenUsageProvider("codex"));
  assert.ok(!isTokenUsageProvider("gemini"));
  assert.ok(!isTokenUsageProvider(undefined));

  const record = { v: 1, provider: "codex", agentId: "agent-1", tap: "4321.abc", seq: 3, input: 10, output: 5 };
  assert.deepEqual(usageRecordSchema.parse(record), record);
  assert.equal(usageItemId(usageRecordSchema.parse(record)), "token-usage:4321.abc:3");
  // Not a record: another protocol version, an unknown provider, a negative count, a tap id of any shape.
  for (const bad of [
    { ...record, v: 2 },
    { ...record, provider: "gemini" },
    { ...record, output: -1 },
    { ...record, tap: "any thing" },
    { ...record, seq: 0 },
    { ...record, agentId: "" },
  ]) {
    assert.equal(usageRecordSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  // A field the plugin does not know is not stored.
  const parsed = usageRecordSchema.parse({ ...record, extra: 1 });
  assert.ok(!("extra" in parsed));
});

test("what a row keeps is checked the same way", () => {
  const data = { provider: "claude", input: 1, cacheRead: 2, cacheWrite: 3, output: 4, reasoning: 5, decodeMs: 6 };
  assert.deepEqual(tokenUsageItemDataSchema.parse(data), data);
  assert.equal(tokenUsageItemDataSchema.safeParse({ ...data, input: 1.5 }).success, false);
  assert.equal(tokenUsageItemDataSchema.safeParse({ provider: "zcode" }).success, false);
});
