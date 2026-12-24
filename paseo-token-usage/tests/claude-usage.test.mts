import test from "node:test";
import assert from "node:assert/strict";
import { createClaudeUsageParser } from "../server/tap/claude-usage.cjs";
import type { UsageCounts } from "../server/tap/types.ts";

type Event = Record<string, unknown>;
type Parser = ReturnType<typeof createClaudeUsageParser>;

/** A streaming frame as Claude Code forwards it: `parent_tool_use_id` names a subagent's conversation, or is null. */
const frame = (event: Event, parent: string | null = null) =>
  JSON.stringify({ type: "stream_event", uuid: "u", session_id: "s", parent_tool_use_id: parent, event });

/** The assistant message as Claude Code writes it once a response has streamed. */
const assistant = (usage: Record<string, unknown>, parent: string | null = null, id = "msg_1") =>
  JSON.stringify({ type: "assistant", message: { id, type: "message", role: "assistant", usage }, parent_tool_use_id: parent, session_id: "s" });

const start = (usage: Record<string, unknown>, id = "msg_1"): Event => ({ type: "message_start", message: { id, usage } });
const blockStart = (): Event => ({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
const delta = (text: string): Event => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
const blockStop = (): Event => ({ type: "content_block_stop", index: 0 });
const messageDelta = (usage: Record<string, unknown>): Event => ({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage });
const messageStop = (): Event => ({ type: "message_stop" });

/** What the Anthropic API says: the input and the cache as the response opens, the output as it closes. */
const api = {
  opening: { input_tokens: 1234, cache_read_input_tokens: 45000, cache_creation_input_tokens: 3000, output_tokens: 1 },
  closing: { output_tokens: 120 },
};
/** What a stream converted from the Chat protocol says: zeros as it opens, everything as it closes. */
const converted = {
  opening: { input_tokens: 0, output_tokens: 0 },
  closing: { input_tokens: 18062, output_tokens: 482 },
};

/**
 * A response as Claude Code 2.1 writes it, read up to `through` lines before the closing
 * frames; the lines after that are left for the test to send. Returns what was read.
 */
function response(parser: Parser, opening: Record<string, unknown>, through = Infinity): UsageCounts[] {
  const lines: Array<[string, number]> = [
    [frame(start(opening)), 1000],
    [frame(blockStart()), 1050],
    [frame(delta("你")), 1100],
    [frame(delta("好")), 1300],
    [frame(delta("！")), 1550],
    [assistant(opening), 1560],
    [frame(blockStop()), 1570],
  ];
  const records: UsageCounts[] = [];
  lines.slice(0, through).forEach(([line, at]) => records.push(...parser.push(line, at)));
  return records;
}

/** The closing frames of a response, after `response()` read the rest of it. */
function close(parser: Parser, closing: Record<string, unknown>): UsageCounts[] {
  return [...parser.push(frame(messageDelta(closing)), 1600), ...parser.push(frame(messageStop()), 1610)];
}

test("one record per response, read as its message_delta arrives: the order Claude Code 2.1 writes", () => {
  const parser = createClaudeUsageParser();
  // Nothing is read while the response streams, nor from the assistant message, which comes before the last frames.
  assert.deepEqual(response(parser, api.opening), []);
  // Generation runs from the first content frame to the last; the tail up to the closing frame is not generation.
  assert.deepEqual(close(parser, api.closing), [{ input: 1234, cacheRead: 45000, cacheWrite: 3000, output: 120, decodeMs: 500 }]);
  // What follows the record gives nothing more.
  assert.deepEqual(parser.push(assistant({ ...api.opening, output_tokens: 120 }), 1612), []);
  assert.deepEqual(parser.push(frame({ type: "ping" }), 1700), []);
});

test("the output is the response's whole output, not the opening count the assistant message still carries", () => {
  const parser = createClaudeUsageParser();
  response(parser, api.opening);
  // Had the record been read from the assistant message, the output would be 1.
  assert.equal(close(parser, api.closing)[0]?.output, 120);
});

test("a stream that says its usage only as it closes is read all the same", () => {
  const parser = createClaudeUsageParser();
  // A session on a model behind a protocol bridge: nothing but zeros until the last frame, and no cache counts at all.
  assert.deepEqual(response(parser, converted.opening), []);
  assert.deepEqual(close(parser, converted.closing), [{ input: 18062, output: 482, decodeMs: 500 }]);
});

test("where each count is larger is where it is taken from: nothing goes down within a response", () => {
  const parser = createClaudeUsageParser();
  // The closing frame of a newer API repeats the opening counts, and may carry them where the opening frame did not.
  response(parser, { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 });
  assert.deepEqual(close(parser, { input_tokens: 900, cache_read_input_tokens: 7000, cache_creation_input_tokens: 400, output_tokens: 60 }), [
    { input: 900, cacheRead: 7000, cacheWrite: 400, output: 60, decodeMs: 500 },
  ]);
});

test("the assistant message alone is read where no frames came, as without partial messages", () => {
  const parser = createClaudeUsageParser();
  assert.deepEqual(parser.push(assistant({ input_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 40 }), 2000), [
    { input: 12, cacheRead: 0, cacheWrite: 0, output: 40 },
  ]);
  assert.deepEqual(parser.push(assistant({ input_tokens: 3, output_tokens: 5 }), 3000), [{ input: 3, output: 5 }]);
});

test("one frame alone makes no window, and a response with a single frame has no speed", () => {
  const parser = createClaudeUsageParser();
  parser.push(frame(start(api.opening)), 1000);
  parser.push(frame(delta("x")), 1100);
  assert.deepEqual(parser.push(frame(messageDelta(api.closing)), 1200), [{ input: 1234, cacheRead: 45000, cacheWrite: 3000, output: 120 }]);
  // Two frames in the same instant are no window either.
  parser.push(frame(start(api.opening, "msg_2")), 2000);
  parser.push(frame(delta("y")), 2000);
  assert.deepEqual(parser.push(frame(messageDelta(api.closing)), 2100), [{ input: 1234, cacheRead: 45000, cacheWrite: 3000, output: 120 }]);
});

test("an older order, with the assistant message after the closing frames, gives one record too", () => {
  const parser = createClaudeUsageParser();
  assert.deepEqual(
    [
      ...parser.push(frame(start(api.opening)), 1000),
      ...parser.push(frame(blockStart()), 1050),
      ...parser.push(frame(delta("你")), 1100),
      ...parser.push(frame(blockStop()), 1150),
      ...parser.push(frame(messageDelta(api.closing)), 1200),
      ...parser.push(frame(messageStop()), 1210),
      ...parser.push(assistant({ ...api.opening, output_tokens: 120 }), 1215),
    ],
    [{ input: 1234, cacheRead: 45000, cacheWrite: 3000, output: 120, decodeMs: 50 }],
  );
  // The next response, in the order Claude Code 2.1 writes, is read the same way.
  response(parser, api.opening);
  assert.deepEqual(close(parser, api.closing), [{ input: 1234, cacheRead: 45000, cacheWrite: 3000, output: 120, decodeMs: 500 }]);
});

test("subagent messages are left out, and their frames do not touch the session's response", () => {
  const parser = createClaudeUsageParser();
  const subagent = "toolu_sub";
  assert.deepEqual(parser.push(frame(start(api.opening)), 1000), []);
  assert.deepEqual(parser.push(frame(blockStart()), 1050), []);
  assert.deepEqual(parser.push(frame(delta("主")), 1100), []);
  // A subagent's response streams beside the session's own, and closes first.
  assert.deepEqual(parser.push(frame(start({ input_tokens: 900, output_tokens: 1 }, "msg_sub"), subagent), 1150), []);
  assert.deepEqual(parser.push(frame(delta("子"), subagent), 1200), []);
  assert.deepEqual(parser.push(assistant({ input_tokens: 900, output_tokens: 300 }, subagent, "msg_sub"), 1250), []);
  assert.deepEqual(parser.push(frame(messageDelta({ output_tokens: 300 }), subagent), 1260), []);
  assert.deepEqual(parser.push(frame(messageStop(), subagent), 1270), []);
  // The session's own response closes with its own frames alone: 1050 → 1100.
  assert.deepEqual(parser.push(frame(messageDelta(api.closing)), 1300), [
    { input: 1234, cacheRead: 45000, cacheWrite: 3000, output: 120, decodeMs: 50 },
  ]);
});

test("a stray frame gives the next message no speed and loses it nothing", () => {
  const parser = createClaudeUsageParser();
  assert.deepEqual(parser.push(assistant({ input_tokens: 1, output_tokens: 5 }), 10), [{ input: 1, output: 5 }]);
  assert.deepEqual(parser.push(frame(delta("late")), 20), []);
  // A closing frame with no opening frame before it belongs to nothing.
  assert.deepEqual(parser.push(frame(messageDelta(api.closing)), 25), []);
  assert.deepEqual(parser.push(assistant({ input_tokens: 1, output_tokens: 6 }), 30), [{ input: 1, output: 6 }]);
});

test("the frames of a response that never closed are dropped when the next one begins", () => {
  const parser = createClaudeUsageParser();
  parser.push(frame(start(api.opening)), 1000);
  parser.push(frame(delta("a")), 1100);
  parser.push(frame(delta("b")), 1400);
  // The API fails mid-stream; Claude Code tries again.
  parser.push(frame(start({ input_tokens: 1234, cache_read_input_tokens: 46000, output_tokens: 1 }, "msg_2")), 2000);
  parser.push(frame(delta("c")), 2100);
  parser.push(frame(delta("d")), 2200);
  assert.deepEqual(parser.push(frame(messageDelta({ output_tokens: 30 })), 2300), [{ input: 1234, cacheRead: 46000, output: 30, decodeMs: 100 }]);
});

test("newer API versions spread the cache-write count over its two lifetimes, and tell thinking tokens apart", () => {
  const parser = createClaudeUsageParser();
  response(parser, {
    input_tokens: 10,
    cache_read_input_tokens: 200,
    cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 20 },
    output_tokens: 1,
  });
  assert.deepEqual(close(parser, { output_tokens: 700, output_tokens_details: { thinking_tokens: 600 } }), [
    { input: 10, cacheRead: 200, cacheWrite: 120, output: 700, reasoning: 600, decodeMs: 500 },
  ]);
});

test("a response that counted nothing gives nothing", () => {
  const parser = createClaudeUsageParser();
  assert.deepEqual(response(parser, { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }), []);
  assert.deepEqual(close(parser, { output_tokens: 0 }), []);
  assert.deepEqual(parser.push(assistant({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }), 1), []);
  assert.deepEqual(parser.push(JSON.stringify({ type: "assistant", message: { id: "m", content: [] } }), 1), []);
});

test("lines that are not JSON, or not a kind read here, give nothing", () => {
  const parser = createClaudeUsageParser();
  const lines = [
    "",
    "not json",
    "[1,2]",
    // Claude Code's result line does not start with its kind.
    '{"duration_api_ms":1816,"stop_reason":"end_turn","usage":{"output_tokens":5},"type":"result"}',
    '{"id":"x","type":"assistant"}',
    frame({ type: "ping" }),
    frame({ type: "content_block_stop", index: 0 }),
  ];
  for (const line of lines) assert.deepEqual(parser.push(line, 1), [], line);
});
