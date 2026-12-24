import test from "node:test";
import assert from "node:assert/strict";
import { createClaudeUsageParser } from "../server/tap/claude-usage.cjs";
import type { UsageCounts } from "../server/tap/types.ts";

type Event = Record<string, unknown>;

/** A streaming frame as Claude Code forwards it: `parent_tool_use_id` names a subagent's conversation, or is null. */
const frame = (event: Event, parent: string | null = null) =>
  JSON.stringify({ type: "stream_event", uuid: "u", session_id: "s", parent_tool_use_id: parent, event });

/** A settled assistant message with its usage. */
const assistant = (usage: Record<string, unknown>, parent: string | null = null, id = "msg_1") =>
  JSON.stringify({
    type: "assistant",
    uuid: "u",
    session_id: "s",
    parent_tool_use_id: parent,
    message: { id, type: "message", role: "assistant", usage },
  });

const start = (input: number, cacheRead: number, cacheWrite: number, id = "msg_1"): Event => ({
  type: "message_start",
  message: {
    id,
    usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: 3 },
  },
});

const delta = (text: string): Event => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });

const blockStart = (): Event => ({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });

const usageOf = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
  input_tokens: input,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheWrite,
  output_tokens: output,
});

/** The whole run of a request: its message streams, then settles. */
function oneRequest(parser: ReturnType<typeof createClaudeUsageParser>, frames: Array<[Event, number]>): UsageCounts[] {
  const records: UsageCounts[] = [];
  records.push(...parser.push(frame(start(3, 45000, 1200)), 1000));
  for (const [event, at] of frames) records.push(...parser.push(frame(event), at));
  records.push(...parser.push(frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 100 } }), 1600));
  records.push(...parser.push(frame({ type: "message_stop" }), 1610));
  records.push(...parser.push(assistant(usageOf(3, 45000, 1200, 100)), 1612));
  return records;
}

test("one record per settled assistant message of the session's own conversation", () => {
  const parser = createClaudeUsageParser();
  const records = oneRequest(parser, [
    [blockStart(), 1050],
    [delta("你"), 1100],
    [delta("好"), 1300],
    [delta("！"), 1550],
  ]);
  // Generation is measured from the first content frame to the last; the tail up to the settling is not generation.
  assert.deepEqual(records, [{ input: 3, cacheRead: 45000, cacheWrite: 1200, output: 100, decodeMs: 500 }]);
});

test("nothing is read until the message settles, and the other lines give nothing on their own", () => {
  const parser = createClaudeUsageParser();
  const before = [
    parser.push(JSON.stringify({ type: "system", subtype: "init", session_id: "s" }), 1),
    parser.push(frame(start(3, 45000, 1200)), 1000),
    parser.push(frame(delta("你")), 1100),
    parser.push(JSON.stringify({ type: "user", message: { content: "hi" } }), 1200),
  ];
  assert.deepEqual(before, [[], [], [], []]);
});

test("without streaming frames there is no speed, and the counts still are", () => {
  const parser = createClaudeUsageParser();
  assert.deepEqual(parser.push(assistant(usageOf(12, 0, 0, 40)), 2000), [
    { input: 12, cacheRead: 0, cacheWrite: 0, output: 40 },
  ]);
});

test("one frame alone does not make a window", () => {
  const parser = createClaudeUsageParser();
  parser.push(frame(start(1, 2, 3)), 1000);
  parser.push(frame(delta("x")), 1100);
  assert.deepEqual(parser.push(assistant({ input_tokens: 1, output_tokens: 20 }), 1200), [
    { input: 1, cacheRead: undefined, cacheWrite: undefined, output: 20 },
  ]);
});

test("subagent messages are left out, and their frames do not touch the session's window", () => {
  const parser = createClaudeUsageParser();
  const subagent = "toolu_sub";
  assert.deepEqual(parser.push(frame(start(3, 45000, 1200)), 1000), []);
  assert.deepEqual(parser.push(frame(blockStart()), 1050), []);
  assert.deepEqual(parser.push(frame(delta("主")), 1100), []);
  // A subagent's request streams beside the session's own, and settles first.
  assert.deepEqual(parser.push(frame(start(500, 0, 0, "msg_sub"), subagent), 1150), []);
  assert.deepEqual(parser.push(frame(delta("子"), subagent), 1200), []);
  assert.deepEqual(parser.push(frame({ type: "message_stop" }, subagent), 1900), []);
  assert.deepEqual(parser.push(assistant(usageOf(500, 0, 0, 900), subagent, "msg_sub"), 1905), []);
  // The session's own message settles with its own frames alone: 1050 → 1100.
  assert.deepEqual(parser.push(assistant(usageOf(3, 45000, 1200, 100)), 1910), [
    { input: 3, cacheRead: 45000, cacheWrite: 1200, output: 100, decodeMs: 50 },
  ]);
});

test("a stray frame after a message settled gives the next message no speed", () => {
  const parser = createClaudeUsageParser();
  assert.deepEqual(parser.push(assistant(usageOf(1, 0, 0, 5)), 10), [{ input: 1, cacheRead: 0, cacheWrite: 0, output: 5 }]);
  parser.push(frame(delta("late")), 20);
  assert.deepEqual(parser.push(assistant(usageOf(1, 0, 0, 6)), 30), [{ input: 1, cacheRead: 0, cacheWrite: 0, output: 6 }]);
});

test("the frames of a request that never settled are dropped when the next one begins", () => {
  const parser = createClaudeUsageParser();
  parser.push(frame(start(3, 45000, 1200)), 1000);
  parser.push(frame(delta("a")), 1100);
  parser.push(frame(delta("b")), 1400);
  // The API fails mid-stream; Claude Code tries again.
  parser.push(frame(start(3, 46000, 0)), 2000);
  parser.push(frame(delta("c")), 2100);
  assert.deepEqual(parser.push(assistant(usageOf(3, 46000, 0, 30)), 2200), [
    { input: 3, cacheRead: 46000, cacheWrite: 0, output: 30 },
  ]);
});

test("newer API versions spread the cache-write count over its two lifetimes", () => {
  const parser = createClaudeUsageParser();
  assert.deepEqual(
    parser.push(
      assistant({
        input_tokens: 10,
        cache_read_input_tokens: 200,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 20 },
        output_tokens: 7,
      }),
      1,
    ),
    [{ input: 10, cacheRead: 200, cacheWrite: 120, output: 7 }],
  );
});

test("a message that counted nothing gives nothing", () => {
  const parser = createClaudeUsageParser();
  assert.deepEqual(parser.push(assistant(usageOf(0, 0, 0, 0)), 1), []);
  assert.deepEqual(parser.push(JSON.stringify({ type: "assistant", message: { id: "m", content: [] } }), 1), []);
});

test("lines that are not JSON, or not a kind read here, give nothing", () => {
  const parser = createClaudeUsageParser();
  const lines = [
    "",
    "not json",
    "[1,2]",
    '{"type":"result","usage":{"output_tokens":5}}',
    '{"id":"x","type":"assistant"}',
    frame({ type: "ping" }),
    frame({ type: "content_block_stop", index: 0 }),
  ];
  for (const line of lines) assert.deepEqual(parser.push(line, 1), [], line);
});
