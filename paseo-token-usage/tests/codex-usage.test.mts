import test from "node:test";
import assert from "node:assert/strict";
import { createCodexUsageParser } from "../server/tap/codex-usage.cjs";
import type { UsageCounts } from "../server/tap/types.ts";

type Params = Record<string, unknown>;

/** A notification the app-server sends, in the camelCase protocol. */
const note = (method: string, params: Params) => JSON.stringify({ method, params });

const thread = "0198a7c0-1111-7000-8000-000000000001";
const otherThread = "0198a7c0-2222-7000-8000-000000000002";

/** A breakdown: `input` includes `cached`; `total` is input and output together. */
const used = (input: number, cached: number, output: number, reasoning = 0) => ({
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  reasoningOutputTokens: reasoning,
  totalTokens: input + output,
});

/** A usage report: of the turn named, `turn-1` of the session's thread unless said otherwise. */
const tokenUsage = (
  last: ReturnType<typeof used>,
  total: ReturnType<typeof used>,
  threadId: string | null = thread,
  turnId: string | null = "turn-1",
) => {
  const params: Params = { threadId, tokenUsage: { last, total, modelContextWindow: 272_000 } };
  if (turnId !== null) params.turnId = turnId;
  return note("thread/tokenUsage/updated", params);
};

const itemStarted = (id: string, type: string, startedAtMs: number, threadId: string | null = thread) =>
  note("item/started", { threadId, turnId: "turn-1", startedAtMs, item: { id, type, text: "", summary: [] } });

/** The parser with a started thread behind it, the way Paseo opens a session. */
function openedParser() {
  const parser = createCodexUsageParser();
  parser.stdin('{"id":1,"method":"initialize","params":{"clientInfo":{"name":"paseo","version":"0"}}}');
  parser.stdin('{"id":2,"method":"thread/start","params":{"cwd":"/w","approvalPolicy":"never"}}');
  parser.push('{"id":2,"result":{"thread":{"id":"' + thread + '","preview":"hi","createdAt":1}}}', 100);
  return parser;
}

test("the session's thread is learned from the response to its start or resume, and only there", () => {
  const parser = createCodexUsageParser();
  // No request was seen, so no response is read as naming a thread.
  parser.push('{"id":9,"result":{"thread":{"id":"' + otherThread + '"}}}', 1);
  parser.stdin('{"id":2,"method":"thread/resume","params":{"threadId":"' + thread + '"}}');
  assert.deepEqual(parser.push('{"id":2,"result":{"thread":{"id":"' + thread + '","preview":"hi"}}}', 2), []);
  assert.deepEqual(parser.push(note("turn/started", { threadId: otherThread, turn: { id: "t" } }), 10), []);
  assert.deepEqual(parser.push(tokenUsage(used(100, 0, 10), used(100, 0, 10), otherThread), 20), []);
  // The response to some other request names no thread.
  parser.push('{"id":40,"result":{"thread":{"id":"' + otherThread + '"}}}', 25);
  parser.push(note("turn/started", { threadId: thread, turn: { id: "turn-1" } }), 30);
  assert.deepEqual(parser.push(tokenUsage(used(100, 0, 10), used(100, 0, 10)), 40), [
    { input: 100, cacheRead: 0, cacheWrite: undefined, output: 10, reasoning: 0 },
  ]);
});

test("one record per notification whose total moved while a turn was running", () => {
  const parser = openedParser();
  // A thread reports its usage when it opens; no request ran.
  assert.deepEqual(parser.push(tokenUsage(used(900, 800, 50), used(900, 800, 50)), 200), []);
  assert.deepEqual(parser.push(note("turn/started", { threadId: thread, turn: { id: "turn-1" } }), 1000), []);
  // The model reasons, then calls a tool; the tool is not the model's output.
  assert.deepEqual(parser.push(itemStarted("i1", "reasoning", 1100), 1105), []);
  assert.deepEqual(parser.push(itemStarted("i2", "commandExecution", 1900), 1902), []);
  assert.deepEqual(parser.push(tokenUsage(used(11000, 10000, 300, 200), used(11900, 10800, 350, 200)), 1905), [
    // Codex counts cached tokens inside its input; the row shows the two apart.
    { input: 1000, cacheRead: 10000, cacheWrite: undefined, output: 300, reasoning: 200, decodeMs: 805 },
  ]);
  // Reported again with the total where it was: not a request.
  assert.deepEqual(parser.push(tokenUsage(used(11000, 10000, 300, 200), used(11900, 10800, 350, 200)), 1950), []);
  // A response that is only a tool call has no window of the model's output.
  assert.deepEqual(parser.push(itemStarted("i3", "commandExecution", 3000), 3002), []);
  assert.deepEqual(parser.push(tokenUsage(used(13000, 12000, 80), used(12980, 11800, 430, 200)), 3300), [
    { input: 1000, cacheRead: 12000, cacheWrite: undefined, output: 80, reasoning: 0 },
  ]);
  // An agent message following a reasoning item: the window runs to the response completing.
  assert.deepEqual(parser.push(itemStarted("i4", "reasoning", 4000), 4005), []);
  assert.deepEqual(parser.push(itemStarted("i5", "agentMessage", 4500), 4505), []);
  assert.deepEqual(parser.push(tokenUsage(used(13100, 12900, 900, 600), used(13080, 11700, 1330, 800)), 5000), [
    { input: 200, cacheRead: 12900, cacheWrite: undefined, output: 900, reasoning: 600, decodeMs: 1000 },
  ]);
  // Reported again after the turn: not a request.
  assert.deepEqual(parser.push(note("turn/completed", { threadId: thread, turn: { id: "turn-1", status: "completed" } }), 5010), []);
  assert.deepEqual(parser.push(tokenUsage(used(13100, 12900, 900, 600), used(13100, 12900, 1500, 800)), 5020), []);
});

test("another thread's usage is not the session's", () => {
  const parser = openedParser();
  parser.push(note("turn/started", { threadId: thread, turn: { id: "turn-1" } }), 1000);
  assert.deepEqual(parser.push(itemStarted("s1", "agentMessage", 1100, otherThread), 1102), []);
  assert.deepEqual(parser.push(tokenUsage(used(50, 0, 500), used(50, 0, 500), otherThread), 1200), []);
  assert.deepEqual(parser.push(tokenUsage(used(100, 0, 20), used(150, 0, 520)), 1300), [
    { input: 100, cacheRead: 0, cacheWrite: undefined, output: 20, reasoning: 0 },
  ]);
});

test("a thread no start or resume named is taken to be the session's from its first report", () => {
  const parser = createCodexUsageParser();
  assert.deepEqual(parser.push(note("turn/started", { threadId: otherThread, turn: { id: "t" } }), 10), []);
  assert.deepEqual(parser.push(tokenUsage(used(10, 0, 5), used(10, 0, 5), otherThread, "t"), 20), [
    { input: 10, cacheRead: 0, cacheWrite: undefined, output: 5, reasoning: 0 },
  ]);
});

test("a resume's response names the thread without its history being read", () => {
  const parser = createCodexUsageParser();
  const history = JSON.stringify({ items: Array.from({ length: 5000 }, (_, index) => ({ id: `i${index}`, text: "x".repeat(200) })) });
  parser.stdin('{"id":"req-7","method":"thread/resume","params":{"threadId":"' + thread + '"}}');
  const response = '{"id":"req-7","result":{"thread":{"preview":"p","created_at":1,"history":' + history + ',"id":"' + thread + '"}}}';
  assert.ok(response.length > 4096);
  assert.deepEqual(parser.push(response, 1), []);
  parser.push(note("turn/started", { threadId: thread, turn: { id: "t" } }), 10);
  assert.deepEqual(parser.push(tokenUsage(used(10, 0, 5), used(10, 0, 5), thread, "t"), 20), [
    { input: 10, cacheRead: 0, cacheWrite: undefined, output: 5, reasoning: 0 },
  ]);
  assert.deepEqual(parser.push(tokenUsage(used(10, 0, 5), used(10, 0, 5), otherThread), 30), []);
});

test("older servers answer with snake_case fields and thread_id", () => {
  const parser = createCodexUsageParser();
  parser.stdin('{"id":3,"method":"thread/start","params":{"cwd":"/w"}}');
  parser.push('{"id":3,"result":{"thread_id":"' + thread + '"}}', 1);
  parser.push(note("turn/started", { thread_id: thread, turn_id: "t" }), 10);
  parser.push(note("item/started", { thread_id: thread, item: { id: "a", type: "agent_message", text: "" } }), 20);
  const snake = {
    input_tokens: 2000,
    cached_input_tokens: 1500,
    output_tokens: 120,
    reasoning_output_tokens: 90,
    total_tokens: 2120,
    cache_write_input_tokens: 300,
  };
  const moved = { ...snake, total_tokens: 4000, input_tokens: 3880 };
  assert.deepEqual(parser.push(note("thread/tokenUsage/updated", { thread_id: thread, token_usage: { last: snake, total: moved } }), 400), [
    { input: 500, cacheRead: 1500, cacheWrite: 300, output: 120, reasoning: 90 },
  ]);
});

test("lines that are not read give nothing", () => {
  const parser = openedParser();
  parser.push(note("turn/started", { threadId: thread, turn: { id: "turn-1" } }), 1000);
  const lines = [
    "",
    "not json",
    "[1,2]",
    JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: thread, itemId: "i", delta: "hi" } }),
    JSON.stringify({ method: "item/completed", params: { threadId: thread, completedAtMs: 5, item: { id: "i", type: "agentMessage" } } }),
    // A usage report without a breakdown.
    note("thread/tokenUsage/updated", { threadId: thread, tokenUsage: {} }),
    // A command's output, far too long to be a report.
    note("item/completed", { threadId: thread, item: { id: "c", type: "commandExecution", aggregatedOutput: "x".repeat(2_000_000) } }),
  ];
  for (const line of lines) assert.deepEqual(parser.push(line, 1500), [], line.slice(0, 60));
  // A line with its keys in another order is still read.
  assert.deepEqual(
    parser.push(JSON.stringify({ params: { threadId: thread, tokenUsage: { last: used(9, 0, 1), total: used(9, 0, 1) } }, method: "thread/tokenUsage/updated" }), 1600),
    [{ input: 9, cacheRead: 0, cacheWrite: undefined, output: 1, reasoning: 0 }],
  );
});

test("a turn that begins or ends in a notification too long to be parsed is still known to", () => {
  const parser = openedParser();
  parser.push(note("turn/started", { threadId: thread, turn: { id: "turn-1" } }), 1000);
  parser.push(itemStarted("i1", "agentMessage", 1100), 1102);
  assert.deepEqual(parser.push(tokenUsage(used(1000, 0, 20), used(1000, 0, 20)), 1500), [
    { input: 1000, cacheRead: 0, cacheWrite: undefined, output: 20, reasoning: 0, decodeMs: 400 },
  ]);
  // A completed turn's notification carries every item of the turn, a command's whole output included.
  const output = { id: "c", type: "commandExecution", aggregatedOutput: "x".repeat(2_000_000) };
  const completed = note("turn/completed", { threadId: thread, turn: { id: "turn-1", status: "completed", items: [output] } });
  assert.ok(completed.length > 1024 * 1024);
  assert.deepEqual(parser.push(completed, 1600), []);
  // The total moves with no turn running: another thread's work reported here, not a request.
  assert.deepEqual(parser.push(tokenUsage(used(1000, 0, 20), used(2000, 0, 40)), 1700), []);
  // Another thread's turn ending the same way is none of this session's.
  assert.deepEqual(parser.push(note("turn/started", { threadId: otherThread, turn: { id: "o", status: "inProgress", items: [output] } }), 1800), []);
  assert.deepEqual(parser.push(tokenUsage(used(1000, 0, 20), used(3000, 0, 60)), 1850), []);
  const started = note("turn/started", { threadId: thread, turnId: "turn-2", turn: { id: "turn-2", status: "inProgress", items: [output] } });
  assert.ok(started.length > 1024 * 1024);
  assert.deepEqual(parser.push(started, 2000), []);
  // The turn before, told again now that another runs: not a request, its turn read off the head of a line too long to parse.
  assert.deepEqual(parser.push(tokenUsage(used(1000, 0, 20), used(2500, 0, 50), thread, "turn-1"), 2050), []);
  parser.push(itemStarted("i2", "agentMessage", 2100), 2102);
  assert.deepEqual(parser.push(tokenUsage(used(500, 0, 7), used(3500, 0, 67), thread, "turn-2"), 2500), [
    { input: 500, cacheRead: 0, cacheWrite: undefined, output: 7, reasoning: 0, decodeMs: 400 },
  ]);
});

test("stdin is only read for the requests that name a thread", () => {
  const parser = createCodexUsageParser();
  parser.stdin('{"id":1,"method":"initialize","params":{}}');
  parser.stdin('{"id":"big","method":"turn/start","params":{"threadId":"' + thread + '","input":[{"text":"' + "x".repeat(3_000_000) + '"}]}}');
  // Neither was a thread request, so the response to neither is taken as naming one.
  parser.push('{"id":"big","result":{"thread":{"id":"' + otherThread + '"}}}', 1);
  parser.push(note("turn/started", { threadId: thread, turn: { id: "t" } }), 10);
  assert.deepEqual(parser.push(tokenUsage(used(10, 0, 5), used(10, 0, 5), thread, "t"), 20), [
    { input: 10, cacheRead: 0, cacheWrite: undefined, output: 5, reasoning: 0 },
  ]);
});

test("the usage a thread reports again as it resumes is no request, wherever it arrives", () => {
  // A session opened on an existing thread: the resume's answer names it, and what the thread last used is reported again at once.
  const resumed = () => {
    const parser = createCodexUsageParser();
    parser.stdin('{"id":2,"method":"thread/resume","params":{"threadId":"' + thread + '"}}');
    parser.push('{"id":2,"result":{"thread":{"id":"' + thread + '"}}}', 1);
    return parser;
  };
  const before = tokenUsage(used(11000, 10000, 300, 200), used(11000, 10000, 300, 200), thread, "turn-before");
  const first = tokenUsage(used(12000, 11000, 500, 300), used(23000, 21000, 800, 500), thread, "turn-1");
  const row = { input: 1000, cacheRead: 11000, cacheWrite: undefined, output: 500, reasoning: 300, decodeMs: 400 };
  // The order codex app-server 0.180 writes: the report comes before the first turn begins.
  const early = resumed();
  assert.deepEqual(early.push(before, 2), []);
  early.push(note("turn/started", { threadId: thread, turn: { id: "turn-1" } }), 1000);
  early.push(itemStarted("i1", "agentMessage", 1100), 1102);
  assert.deepEqual(early.push(first, 1500), [row]);
  // Should it come after the turn began, it still names the turn before: not the response in hand, but the total it moved is the one known.
  const late = resumed();
  late.push(note("turn/started", { threadId: thread, turn: { id: "turn-1" } }), 1000);
  assert.deepEqual(late.push(before, 1001), []);
  late.push(itemStarted("i1", "agentMessage", 1100), 1102);
  assert.deepEqual(late.push(first, 1500), [row]);
  // A report that names no turn, or a turn that began without its name, is read as it was.
  const nameless = resumed();
  nameless.push(note("turn/started", { threadId: thread }), 1000);
  assert.deepEqual(nameless.push(tokenUsage(used(11000, 10000, 300, 200), used(11000, 10000, 300, 200), thread, "turn-before"), 1001), [
    { input: 1000, cacheRead: 10000, cacheWrite: undefined, output: 300, reasoning: 200 },
  ]);
  nameless.push(note("turn/started", { threadId: thread, turn: { id: "turn-1" } }), 2000);
  assert.deepEqual(nameless.push(tokenUsage(used(12000, 11000, 500, 300), used(23000, 21000, 800, 500), thread, null), 2500), [
    { input: 1000, cacheRead: 11000, cacheWrite: undefined, output: 500, reasoning: 300 },
  ]);
});

test("what the model began to write in a turn that ended without a report times nothing in the next", () => {
  const parser = openedParser();
  parser.push(note("turn/started", { threadId: thread, turn: { id: "turn-1" } }), 1000);
  parser.push(itemStarted("i1", "agentMessage", 1100), 1102);
  // The turn is stopped before its response completes, and nothing reports for it.
  parser.push(note("turn/completed", { threadId: thread, turn: { id: "turn-1", status: "interrupted" } }), 1300);
  parser.push(note("turn/started", { threadId: thread, turn: { id: "turn-2" } }), 5000);
  parser.push(itemStarted("i2", "agentMessage", 5100), 5102);
  assert.deepEqual(parser.push(tokenUsage(used(100, 0, 20), used(200, 0, 40), thread, "turn-2"), 5500), [
    { input: 100, cacheRead: 0, cacheWrite: undefined, output: 20, reasoning: 0, decodeMs: 400 },
  ]);
});
