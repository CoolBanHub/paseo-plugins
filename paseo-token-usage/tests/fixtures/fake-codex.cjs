// @ts-nocheck
"use strict";

// A stand-in for `codex app-server`, for the tap's tests: newline-delimited
// JSON-RPC on stdio, in the camelCase protocol of Codex 0.179. It answers the
// requests Paseo sends and reports usage as the real server does:
//
//   initialize   answered
//   thread/start a `thread/started` notification, then a response naming the thread
//   turn/start   a turn with two model responses — the model reasons and
//                calls a tool, then calls a tool straight away — each reported
//                as it completes, then `turn/completed`
//
// Its input is answered as it arrives; the end of it ends the stand-in.

const THREAD = "0198a7c0-1111-7000-8000-000000000001";
const SUBAGENT_THREAD = "0198a7c0-2222-7000-8000-000000000002";

const used = (input, cached, output, reasoning) => ({
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  reasoningOutputTokens: reasoning,
  totalTokens: input + output,
});

let total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };

function add(breakdown) {
  total = {
    inputTokens: total.inputTokens + breakdown.inputTokens,
    cachedInputTokens: total.cachedInputTokens + breakdown.cachedInputTokens,
    outputTokens: total.outputTokens + breakdown.outputTokens,
    reasoningOutputTokens: total.reasoningOutputTokens + breakdown.reasoningOutputTokens,
    totalTokens: total.totalTokens + breakdown.totalTokens,
  };
}

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const note = (method, params) => send({ method, params });

function tokenUsage(last, threadId = THREAD) {
  note("thread/tokenUsage/updated", {
    threadId,
    turnId: "turn-1",
    tokenUsage: { last, total, modelContextWindow: 272000 },
  });
}

function itemStarted(id, type, startedAtMs, threadId = THREAD) {
  note("item/started", { threadId, turnId: "turn-1", startedAtMs, item: { id, type, text: "", summary: [] } });
}

/** What a turn looks like. `wait` resolves after `ms`; times are the clock's own, as the real server's are. */
async function turn(wait) {
  note("turn/started", { threadId: THREAD, turn: { id: "turn-1", status: "inProgress" } });
  // The server says the usage it had, with the total where it was.
  tokenUsage(used(0, 0, 0, 0));

  // First response: the model reasons for a while, then calls a tool.
  const first = Date.now();
  itemStarted("i1", "reasoning", first);
  await wait(40);
  note("item/completed", { threadId: THREAD, turnId: "turn-1", completedAtMs: Date.now(), item: { id: "i1", type: "reasoning" } });
  const firstUsage = used(11000, 10000, 300, 200);
  add(firstUsage);
  tokenUsage(firstUsage);
  // Said again, with the total where it was.
  tokenUsage(firstUsage);
  itemStarted("i2", "commandExecution", Date.now());
  await wait(10);

  // A subagent works on a thread of its own meanwhile; that is not the session's usage.
  const subagent = used(50, 0, 500, 400);
  tokenUsage(subagent, SUBAGENT_THREAD);

  // Second response: only a tool call, so the model's output has no window of its own.
  const second = used(13000, 12000, 80, 0);
  add(second);
  tokenUsage(second);
  note("item/started", { threadId: THREAD, turnId: "turn-1", startedAtMs: Date.now(), item: { id: "i3", type: "commandExecution" } });
  note("turn/completed", { threadId: THREAD, turn: { id: "turn-1", status: "completed", error: null } });
}

async function main() {
  let pending = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    pending += chunk;
    let end = pending.indexOf("\n");
    while (end >= 0) {
      void request(JSON.parse(pending.slice(0, end)));
      pending = pending.slice(end + 1);
      end = pending.indexOf("\n");
    }
  });
  process.stdin.resume();
  process.stderr.write("codex app-server: logging to stderr\n");
}

async function request(message) {
  if (message.method === "initialize") {
    send({ id: message.id, result: { userAgent: "codex 0.179.0" } });
    return;
  }
  if (message.method === "thread/start") {
    note("thread/started", { thread: { id: THREAD, preview: "hi" } });
    send({ id: message.id, result: { thread: { id: THREAD, preview: "hi", createdAt: 1, modelProvider: "openai" } } });
    return;
  }
  if (message.method === "turn/start") {
    await turn((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }
}

void main();
