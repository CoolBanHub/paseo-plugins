import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isTypedTurn, lastAssistantText, turnEntries, type TimelineEntryLike } from "../server/timeline.ts";

describe("lastAssistantText", () => {
  it("reads the real refetch entry shape (entry.item)", () => {
    const entries = [
      { provider: "claude", item: { type: "user_message", text: "问题" } },
      { provider: "claude", item: { type: "assistant_message", text: "答案" } },
    ];
    assert.equal(lastAssistantText(entries), "答案");
  });

  it("returns the latest non-empty assistant message", () => {
    const entries = [
      { item: { type: "assistant_message", text: "旧的" } },
      { item: { type: "assistant_message", text: "新的" } },
    ];
    assert.equal(lastAssistantText(entries), "新的");
  });

  it("returns null for flat legacy entries or empty pages", () => {
    // @ts-expect-error legacy flat entries are not the daemon contract
    assert.equal(lastAssistantText([{ type: "assistant_message", text: "flat" }]), null);
    assert.equal(lastAssistantText([]), null);
    assert.equal(lastAssistantText(undefined), null);
  });
});

/** One timeline entry as the daemon shapes it; only type and text are read. */
const entry = (turnId: string, item: Record<string, unknown>): TimelineEntryLike => ({
  turnId,
  item: item as TimelineEntryLike["item"],
});

/**
 * A whole-turn page as Paseo 0.23 returned it for a turn a child agent's
 * result woke: no user message, the delivery projected as a tool call whose
 * callId carries the daemon's prefix, then the agent's work and answer.
 */
const CHILD_RESULT_TURN: TimelineEntryLike[] = [
  entry("acp:ab97:idle:acp:e9ac", {
    type: "tool_call",
    callId: "paseo-agent-message:ab97:idle:acp:e9ac",
    name: "agent_finished",
    status: "completed",
    error: null,
    detail: { type: "plain_text", label: "添加 score A 记录", text: "Agent 31883c7f finished." },
  }),
  entry("acp:ab97:idle:acp:e9ac", { type: "reasoning", text: "Verify, then report." }),
  entry("acp:ab97:idle:acp:e9ac", { type: "tool_call", name: "Shell", status: "completed" }),
  entry("acp:ab97:idle:acp:e9ac", { type: "assistant_message", text: "已经完成新增并验证。" }),
];

describe("turnEntries", () => {
  it("keeps only the entries of the turn an event named", () => {
    const entries = [entry("acp:old", { type: "assistant_message", text: "已启动，完成后汇报。" }), ...CHILD_RESULT_TURN];
    const own = turnEntries(entries, "acp:ab97:idle:acp:e9ac");
    assert.ok(own);
    assert.equal(own.length, CHILD_RESULT_TURN.length);
    assert.equal(lastAssistantText(own), "已经完成新增并验证。");
  });

  it("is null when nothing is from that turn, or the host pages without turn ids", () => {
    assert.equal(turnEntries(CHILD_RESULT_TURN, "acp:other"), null);
    assert.equal(turnEntries([{ item: { type: "assistant_message", text: "无 id" } }], "acp:x"), null);
    assert.equal(turnEntries([], "acp:x"), null);
    assert.equal(turnEntries(undefined, "acp:x"), null);
  });
});

describe("isTypedTurn", () => {
  it("is false for a turn Paseo began: nothing in it is a user message", () => {
    assert.equal(isTypedTurn(CHILD_RESULT_TURN), false);
  });

  it("is true when a person typed the turn in the Paseo client", () => {
    assert.equal(
      isTypedTurn([
        { turnId: "t", item: { type: "user_message", text: "顺便看一下这个" } },
        { turnId: "t", item: { type: "assistant_message", text: "好的" } },
      ]),
      true,
    );
    // Also when a delivery rode along: the person's message still makes it theirs.
    assert.equal(isTypedTurn([{ turnId: "t", item: { type: "user_message", text: "?" } }, ...CHILD_RESULT_TURN]), true);
  });
});
