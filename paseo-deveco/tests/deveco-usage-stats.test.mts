import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { DevecoUsageTracker, formatUsageMessage } from "../server/usage-stats.ts";

const session = "session-1";

function turnStarted(turnId = "turn-1"): ProviderEvent {
  return { type: "session.turn", sessionId: session, turnId, state: "started" };
}

function contentItem(
  type: "assistant_message" | "reasoning",
  id: string,
  text: string,
): ProviderTimelineItem {
  return { type, id, text } as ProviderTimelineItem;
}

function toolItem(id: string): ProviderTimelineItem {
  return {
    type: "tool_call",
    id,
    callId: id,
    name: "read",
    detail: { type: "plain_text", label: "read" },
    status: "running",
    error: null,
  };
}

function item(item: ProviderTimelineItem): ProviderEvent {
  return { type: "timeline.item", sessionId: session, item };
}

function usage(overrides: Record<string, number | undefined> = {}): ProviderEvent {
  return {
    type: "session.usage",
    sessionId: session,
    turnId: "turn-1",
    usage: {
      inputTokens: 100,
      cachedInputTokens: 200,
      outputTokens: 30,
      ...overrides,
    },
  };
}

test("streaming chunks produce a Token 用量 row with decode speed", () => {
  const tracker = new DevecoUsageTracker();
  assert.equal(tracker.observe(turnStarted(), 1_000), undefined);
  assert.equal(tracker.observe(item(contentItem("assistant_message", "m1", "a")), 2_000), undefined);
  assert.equal(tracker.observe(item(contentItem("assistant_message", "m1", "ab")), 2_500), undefined);
  assert.equal(tracker.observe(item(contentItem("assistant_message", "m1", "abc")), 3_000), undefined);

  const result = tracker.observe(usage(), 3_100);
  assert.deepEqual(result, {
    type: "timeline.item",
    sessionId: session,
    item: {
      type: "notification",
      id: `deveco:${session}:usage:turn-1`,
      level: "info",
      message: "Token 用量：输入 100 · 缓存读 200 · 输出 30 · 速度 30 tok/s",
    },
  });
  // Decode window is first content (2s) to last content (3s): 30 tokens / 1s.
});

test("a single content burst falls back to the turn wall span", () => {
  const tracker = new DevecoUsageTracker();
  tracker.observe(turnStarted(), 0);
  tracker.observe(item(contentItem("assistant_message", "m1", "2")), 5_000);
  const result = tracker.observe(usage({ inputTokens: 1, cachedInputTokens: 0, outputTokens: 10 }), 5_000);
  assert.equal(
    (result as { item?: { message?: string } } | undefined)?.item?.message,
    "Token 用量：输入 1 · 缓存读 0 · 输出 10 · 速度 2 tok/s",
  );
});

test("tool calls close one streaming window and the next reply opens another", () => {
  const tracker = new DevecoUsageTracker();
  tracker.observe(turnStarted(), 0);
  tracker.observe(item(contentItem("assistant_message", "m1", "a")), 1_000);
  tracker.observe(item(contentItem("assistant_message", "m1", "ab")), 2_000);
  tracker.observe(item(toolItem("tool-1")), 2_500);
  tracker.observe(item(contentItem("assistant_message", "m2", "c")), 3_000);
  tracker.observe(item(contentItem("assistant_message", "m2", "cd")), 4_000);

  const result = tracker.observe(usage({ outputTokens: 40 }), 4_500);
  assert.equal(
    (result as { item?: { message?: string } } | undefined)?.item?.message,
    "Token 用量：输入 100 · 缓存读 200 · 输出 40 · 速度 20 tok/s",
  );
  // Two 1s content windows: 40 tokens / 2s.
});

test("context-only usage updates and duplicate snapshots do not add rows", () => {
  const tracker = new DevecoUsageTracker();
  tracker.observe(turnStarted(), 0);
  tracker.observe(item(contentItem("assistant_message", "m1", "x")), 1_000);
  assert.equal(
    tracker.observe(
      { type: "session.usage", sessionId: session, usage: { contextWindowUsedTokens: 100 } },
      1_100,
    ),
    undefined,
  );
  const first = tracker.observe(usage(), 1_200);
  assert.ok(first);
  assert.equal(tracker.observe(usage(), 1_300), undefined);
  const updated = tracker.observe(usage({ outputTokens: 31 }), 1_400);
  assert.equal((updated as { item?: { id?: string } } | undefined)?.item?.id, `deveco:${session}:usage:turn-1`);
});

test("usage after turn completion still finds the completed turn", () => {
  const tracker = new DevecoUsageTracker();
  tracker.observe(turnStarted(), 0);
  tracker.observe(item(contentItem("assistant_message", "m1", "a")), 1_000);
  tracker.observe(item(contentItem("assistant_message", "m1", "ab")), 2_000);
  tracker.observe({ type: "session.turn", sessionId: session, turnId: "turn-1", state: "completed" }, 2_500);
  const result = tracker.observe(usage({ outputTokens: 20 }), 2_500);
  assert.equal(
    (result as { item?: { message?: string } } | undefined)?.item?.message,
    "Token 用量：输入 100 · 缓存读 200 · 输出 20 · 速度 20 tok/s",
  );
});

test("formatUsageMessage omits missing fields and speed", () => {
  assert.equal(formatUsageMessage({ inputTokens: 1500, outputTokens: 20 }), "Token 用量：输入 1.5k · 输出 20");
  assert.equal(formatUsageMessage({}), undefined);
});
