import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createDshConnector } from "../server/dsh-acp.ts";

// The bridge plugin runs inside the dsh process, so it has no TypeScript
// harness of its own. Generate the exact file the connector installs and
// drive it through a fake Cordis context.

const testsDir = dirname(fileURLToPath(import.meta.url));
const mockAgent = join(testsDir, "mock-dsh-agent.cjs");
const noLog = () => undefined;

const home = mkdtempSync(join(tmpdir(), "dsh-bridge-test-"));
const presetPatchRoot = join(home, "web-presets");
const webProfileRoot = join(home, "profiles", "web");
const acpProfileRoot = join(home, "profiles", "acp");
for (const dir of [presetPatchRoot, webProfileRoot, acpProfileRoot]) mkdirSync(dir, { recursive: true });
writeFileSync(join(acpProfileRoot, "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      bai:
        api: openai-completions
        baseURL: https://example.invalid/v1
        apiKeyEnv: BAI_API_KEY
`);
writeFileSync(join(webProfileRoot, "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      bai:
        models:
          - id: deepseek-v4.1-flash
`);
for (const preset of ["standard", "ptc", "minimal", "cordis"]) {
  writeFileSync(join(presetPatchRoot, `${preset}.patch.yml`), `# ${preset}\n`);
}
process.env.DSH_BIN = mockAgent;
process.env.DSH_NODE_PATH = process.execPath;
process.env.PASEO_HOME = home;
process.env.DSH_HOME = home;
process.env.DSH_WEB_PRESET_ROOT = presetPatchRoot;
process.env.DSH_WEB_PROFILE_ROOT = webProfileRoot;
process.env.DSH_ACP_PROFILE_ROOT = acpProfileRoot;

const eventFile = join(home, "bridge-events.jsonl");
const requestDir = join(home, "bridge-requests");
const responseDir = join(home, "bridge-responses");
const commandCatalogFile = join(home, "bridge-commands.json");
writeFileSync(eventFile, "");
writeFileSync(commandCatalogFile, "{}");
mkdirSync(requestDir, { recursive: true });
mkdirSync(responseDir, { recursive: true });
process.env.DSH_EVENT_FILE = eventFile;
process.env.DSH_BRIDGE_REQUEST_DIR = requestDir;
process.env.DSH_BRIDGE_RESPONSE_DIR = responseDir;
process.env.DSH_COMMAND_CATALOG_FILE = commandCatalogFile;

test.after(() => rmSync(home, { recursive: true, force: true }));

type Handler = (...args: unknown[]) => unknown;

// `team` stands in for dsh's optional agentTeams service; without it the
// bridge must still load, as it does in a dsh without Agent Teams.
function fakeContext(team?: unknown) {
  const handlers = new Map<string, Handler[]>();
  const calls = {
    commands: [] as string[],
  };
  const commands = {
    list: () => [{ name: "plan", description: "Toggle plan mode", input: { hint: "[off|message]" } }],
    execute: async (_agent: unknown, line: string) => {
      calls.commands.push(line);
      return { commandId: "command-1", result: { kind: "success", text: `ran ${line}` } };
    },
  };
  const ctx = {
    on(name: string, handler: Handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {};
    },
    get(name: string) {
      if (name === "commands") return commands;
      if (name === "agentTeams") return team;
      if (name === "workingDirectory") return { ensure: async () => "/tmp" };
      return undefined;
    },
    logger: { warn() {} },
    permissionPresets: {
      catalog: async () => ({
        options: [{ value: "workspace-write", name: "Workspace" }],
        defaultPreset: "workspace-write",
      }),
      current: () => "workspace-write",
      set: async () => {},
    },
    agentPresets: {
      mount: async () => {},
      select: async () => {},
      stateOf: () => undefined,
    },
    sessionProjections: { stateOf: () => undefined },
    effect: () => {},
  };
  return {
    ctx,
    calls,
    emit(name: string, ...args: unknown[]) {
      for (const handler of handlers.get(name) ?? []) handler(...args);
    },
    handlers(name: string) {
      return handlers.get(name) ?? [];
    },
  };
}

async function generatedBridgePath(): Promise<string> {
  // Building the preset patches is side-effect free from the bridge's point
  // of view; opening one connector installs the exact file under test.
  const stream = await createDshConnector(noLog, () => ({ cwd: "/tmp", mode: "standard" }))();
  await stream.writable.close();
  return join(home, "plugin-data", "dsh", "agent-presets", "agent-preset-bridge.js");
}

function readEvents(): Array<Record<string, unknown>> {
  return readFileSync(eventFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("the installed bridge mirrors events, questions and commands", async () => {
  const bridgePath = await generatedBridgePath();
  const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}`) as {
    apply(ctx: unknown): void;
  };
  const fake = fakeContext();
  bridge.apply(fake.ctx);

  const agent = { session: { id: "session-1" }, ctx: {} };
  const created = fake.handlers("agent/created");
  assert.equal(created.length, 1);
  await (created[0] as (arg: unknown) => Promise<void>)({ agent });

  // Session events flow into the sidecar the connector tails.
  fake.emit("session/event", { header: { id: "session-1" } }, {
    type: "llm/retry",
    data: { retryId: "r1", retry: 1, maxRetries: 3, delayMs: 1000, failure: { message: "busy" } },
  });
  fake.emit("session/event", { header: { id: "session-1" } }, {
    type: "job/registered",
    data: {
      jobId: "job-1",
      kind: "bash",
      label: "Build",
      toolCall: { callId: "call-1" },
    },
  });
  let events = readEvents();
  assert.equal(events[0]?.kind, "llm-retry");
  assert.equal(events[1]?.kind, "job-registered");

  // A user question is forwarded and resumes with the answer file.
  const questionHandlers = fake.handlers("user-questions/request");
  assert.equal(questionHandlers.length, 1);
  const answerPromise = (questionHandlers[0] as (
    request: unknown,
    next: () => Promise<unknown>,
  ) => Promise<unknown>)({
    agent,
    questions: [{
      id: "q1",
      header: "Confirm",
      question: "Proceed?",
      options: [{ label: "Yes" }, { label: "No" }],
    }],
  }, async () => {
    throw new Error("the bridge should claim the question");
  });
  events = readEvents();
  const question = events.find((event) => event.kind === "question");
  assert.ok(question, "question reached the sidecar");
  const requestId = String((question as { data?: { requestId?: unknown } }).data?.requestId);
  writeFileSync(join(responseDir, `${requestId}.json`), JSON.stringify({
    answers: [{ id: "q1", selected: ["Yes"] }],
  }));
  assert.deepEqual(await answerPromise, { answers: [{ id: "q1", selected: ["Yes"] }] });

  // Commands are executed through the injected services.
  writeFileSync(join(requestDir, "cmd-test.json"), JSON.stringify({
    kind: "command",
    requestId: "cmd-test",
    sessionId: "session-1",
    line: "/plan off",
  }));
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.deepEqual(fake.calls.commands, ["/plan off"]);
  assert.deepEqual(
    JSON.parse(readFileSync(join(responseDir, "cmd-test.json"), "utf8")),
    { ok: true, result: { kind: "success", text: "ran /plan off" } },
  );

  // The command catalog is available to the connector.
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const catalog = JSON.parse(readFileSync(commandCatalogFile, "utf8"));
  assert.deepEqual(catalog["session-1"], [{
    name: "plan",
    description: "Toggle plan mode",
    argumentHint: "[off|message]",
  }]);
});

test("the bridge mirrors usage, turn ends, prompt echoes and stream previews", async () => {
  process.env.DSH_STREAM_REVEAL_MS = "0";
  process.env.DSH_STREAM_INTERVAL_MS = "0";
  const bridgePath = await generatedBridgePath();
  const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}`) as {
    apply(ctx: unknown): void;
  };
  const fake = fakeContext();
  bridge.apply(fake.ctx);
  const agent = { session: { id: "session-2", header: { id: "session-2" } }, ctx: {} };
  await (fake.handlers("agent/created")[0] as (arg: unknown) => Promise<void>)({ agent });

  fake.emit("session/event", { header: { id: "session-2" } }, {
    type: "user/message",
    seq: 11,
    data: { id: "user-11", source: { kind: "user" }, content: [{ type: "text", text: "Fix it" }] },
  });
  // Only a submitted prompt is a rewind target; dsh's own context messages
  // and earlier rewind markers get no echo.
  fake.emit("session/event", { header: { id: "session-2" } }, {
    type: "user/message",
    seq: 12,
    data: { id: "ctx-12", source: { kind: "runtime-context" }, content: [{ type: "text", text: "cwd: /tmp" }] },
  });
  fake.emit("session/event", { header: { id: "session-2" } }, {
    type: "assistant/message",
    time: 12_000,
    data: {
      turn: 3,
      step: 1,
      message: { content: [] },
      usage: { inputTokens: 10, outputTokens: 5 },
      stream: [
        { type: "chunk", time: 9_000, chunk: { type: "block-start", index: 0, blockType: "reasoning" } },
        // Packed runs reconstruct the first non-empty member's time from time0/dt.
        { type: "reasoning-chunks", time0: 10_000, index: 0, dt: [500], texts: ["", "hi"] },
        { type: "chunk", time: 11_000, chunk: { type: "text-delta", text: "ok" } },
      ],
    },
  });
  fake.emit("session/event", { header: { id: "session-2" } }, {
    type: "turn/end",
    data: { turn: 3, reason: { kind: "error", error: { code: "QUOTA", message: "quota text" } } },
  });

  // Streaming frames: quick reveal knobs are zeroed for the test, so chunks
  // surface immediately and the end frame settles the row.
  const streamAgent = { session: { header: { id: "session-2" } } };
  fake.emit("agent/assistant-stream", { agent: streamAgent, frame: { type: "start", attemptId: "at-1", revision: 1, turn: 3, step: 1 } });
  fake.emit("agent/assistant-stream", { agent: streamAgent, frame: { type: "chunk", attemptId: "at-1", revision: 2, index: 0, chunk: { type: "text-delta", text: "Hello " } } });
  fake.emit("agent/assistant-stream", { agent: streamAgent, frame: { type: "chunk", attemptId: "at-1", revision: 3, index: 1, chunk: { type: "text-delta", text: "world" } } });
  fake.emit("agent/assistant-stream", { agent: streamAgent, frame: { type: "end", attemptId: "at-1", revision: 4, index: 2, outcome: { kind: "committed", eventType: "assistant/message", seq: 12 } } });
  // A reasoning delta never reaches the preview.
  fake.emit("agent/assistant-stream", { agent: streamAgent, frame: { type: "start", attemptId: "at-2", revision: 1 } });
  fake.emit("agent/assistant-stream", { agent: streamAgent, frame: { type: "chunk", attemptId: "at-2", revision: 2, index: 0, chunk: { type: "reasoning-delta", text: "hidden" } } });
  fake.emit("agent/assistant-stream", { agent: streamAgent, frame: { type: "end", attemptId: "at-2", revision: 3, index: 1, outcome: { kind: "abandoned" } } });

  const events = readEvents();
  const usage = events.find((event) => event.kind === "usage");
  assert.deepEqual(usage?.data, {
    turn: 3,
    step: 1,
    usage: { inputTokens: 10, outputTokens: 5 },
    decodeMs: 1_500,
  });
  const turnEnd = events.find((event) => event.kind === "turn-end");
  assert.deepEqual(turnEnd?.data, { turn: 3, reason: { kind: "error", error: { code: "QUOTA", message: "quota text" } } });
  assert.deepEqual(
    events.filter((event) => event.kind === "prompt-echo").map((event) => event.data),
    [{ messageId: "user-11", seq: 11, text: "Fix it" }],
    "a submitted prompt is echoed with the dsh id a rewind targets",
  );

  const streamRows = events.filter((event) => event.kind === "stream-row");
  // Zeroed knobs surface every chunk: two running previews then the settled
  // row (production throttles to at most one row per interval).
  assert.equal(streamRows.length, 3, "two running previews and one settled row");
  assert.equal((streamRows[0] as { data?: { text?: string } }).data?.text, "Hello ");
  assert.equal((streamRows[1] as { data?: { text?: string } }).data?.text, "Hello world");
  assert.equal((streamRows[2] as { data?: { text?: string; phase?: string } }).data?.text, "Hello world");
  assert.equal((streamRows[2] as { data?: { phase?: string } }).data?.phase, "completed");
  assert.ok(!events.some((event) => event.kind === "stream-row" && JSON.stringify(event).includes("hidden")),
    "reasoning deltas stay out of the preview");

  delete process.env.DSH_STREAM_REVEAL_MS;
  delete process.env.DSH_STREAM_INTERVAL_MS;
});

test("the bridge derives decode timing from every assistant stream shape", async () => {
  const decodeEvents = join(home, "bridge-decode-events.jsonl");
  writeFileSync(decodeEvents, "");
  const previousEventFile = process.env.DSH_EVENT_FILE;
  process.env.DSH_EVENT_FILE = decodeEvents;
  try {
    const bridgePath = await generatedBridgePath();
    const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}`) as {
      apply(ctx: unknown): void;
    };
    const fake = fakeContext();
    bridge.apply(fake.ctx);
    const agent = { session: { id: "session-decode", header: { id: "session-decode" } }, ctx: {} };
    await (fake.handlers("agent/created")[0] as (arg: unknown) => Promise<void>)({ agent });

    const emitMessage = (step: number, time: number, stream?: unknown[]) => {
      fake.emit("session/event", { header: { id: "session-decode" } }, {
        type: "assistant/message",
        time,
        data: {
          turn: 1,
          step,
          message: { content: [] },
          usage: { outputTokens: 10 },
          ...(stream ? { stream } : {}),
        },
      });
    };
    // An empty delta is not a token; the next non-empty delta starts the clock.
    emitMessage(1, 8_000, [
      { type: "chunk", time: 5_000, chunk: { type: "text-delta", text: "" } },
      { type: "chunk", time: 6_000, chunk: { type: "text-delta", text: "x" } },
    ]);
    emitMessage(2, 8_000, [
      { type: "chunk", time: 5_000, chunk: { type: "reasoning-delta", text: "think" } },
    ]);
    // A named tool-call run starts at its first member.
    emitMessage(3, 8_000, [
      { type: "tool-call-chunks", name: "bash", args: ["x"], time0: 3_000, dt: [1_000] },
    ]);
    // An unnamed run starts at its first non-empty argument.
    emitMessage(4, 8_000, [
      { type: "tool-call-chunks", args: ["", "abc"], time0: 3_000, dt: [1_000] },
    ]);
    emitMessage(5, 8_000);

    const usages = readFileSync(decodeEvents, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { kind?: string; data?: { decodeMs?: number } })
      .filter((event) => event.kind === "usage");
    assert.deepEqual(usages.map((event) => event.data?.decodeMs), [2_000, 3_000, 5_000, 4_000, undefined]);
  } finally {
    process.env.DSH_EVENT_FILE = previousEventFile;
  }
});

test("the bridge checkpoints write/edit calls and records file receipts", async () => {
  const receiptFile = join(home, "bridge-receipts.jsonl");
  writeFileSync(receiptFile, "");
  process.env.DSH_RECEIPT_FILE = receiptFile;
  const bridgePath = await generatedBridgePath();
  const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}`) as {
    apply(ctx: unknown): void;
  };
  const fake = fakeContext();
  bridge.apply(fake.ctx);
  const target = join(home, "checkpoint-target.txt");
  writeFileSync(target, "before-bytes");

  const agent = {
    session: { id: "session-3", header: { id: "session-3" }, snapshotEvents: () => [{ seq: 1 }, { seq: 2 }] },
  };
  const preExecute = fake.handlers("tools/pre-execute")[0] as (
    call: unknown,
    next: () => Promise<unknown>,
  ) => Promise<unknown>;
  const result = fake.handlers("tools/result")[0] as (call: unknown, result: unknown) => void;

  await preExecute({ callId: "w1", name: "write", arguments: JSON.stringify({ file_path: target, content: "after" }), agent }, async () => "done");
  writeFileSync(target, "after");
  result({ callId: "w1", name: "write", agent }, { isError: false });
  // A failed call and a bash call record nothing.
  await preExecute({ callId: "w2", name: "edit", arguments: JSON.stringify({ file_path: target }), agent }, async () => "done");
  result({ callId: "w2", name: "edit", agent }, { isError: true });
  await preExecute({ callId: "w3", name: "bash", arguments: JSON.stringify({ command: "echo hi" }), agent }, async () => "done");
  result({ callId: "w3", name: "bash", agent }, { isError: false });

  const receipts = readFileSync(receiptFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(receipts.length, 1);
  const receipt = receipts[0]!;
  assert.equal(receipt.callId, "w1");
  assert.equal(receipt.sessionId, "session-3");
  assert.equal(receipt.path, target);
  assert.equal(receipt.seq, 2, "the session event count orders receipts against revert tokens");
  assert.equal(receipt.beforeB64, Buffer.from("before-bytes").toString("base64"));
  assert.equal(receipt.afterDigest, createHash("sha256").update("after").digest("hex"));
  delete process.env.DSH_RECEIPT_FILE;
});

test("rewind requests append a native replace marker under the maintenance lock", async () => {
  // Every imported bridge keeps its own 100ms request poll alive, so earlier
  // instances must not race this one for the rewind request; point this
  // instance at fresh directories before it evaluates its env constants.
  const rewindRequestDir = join(home, "rewind-requests");
  const rewindResponseDir = join(home, "rewind-responses");
  mkdirSync(rewindRequestDir, { recursive: true });
  mkdirSync(rewindResponseDir, { recursive: true });
  const previousRequestDir = process.env.DSH_BRIDGE_REQUEST_DIR;
  const previousResponseDir = process.env.DSH_BRIDGE_RESPONSE_DIR;
  process.env.DSH_BRIDGE_REQUEST_DIR = rewindRequestDir;
  process.env.DSH_BRIDGE_RESPONSE_DIR = rewindResponseDir;
  const bridgePath = await generatedBridgePath();
  const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}`) as {
    apply(ctx: unknown): void;
  };
  process.env.DSH_BRIDGE_REQUEST_DIR = previousRequestDir;
  process.env.DSH_BRIDGE_RESPONSE_DIR = previousResponseDir;
  const fake = fakeContext();
  (fake.ctx as { sessions?: unknown }).sessions = { flush: async () => true };
  bridge.apply(fake.ctx);

  const appended: unknown[] = [];
  const events: unknown[] = [];
  for (let seq = 0; seq <= 6; seq += 1) {
    events.push({ seq, type: "turn/start", turn: 1, data: { turn: 1 } });
  }
  events[1] = {
    seq: 1,
    type: "user/message",
    surfaceOp: "append",
    data: { id: "u1", source: { kind: "user" }, content: [{ type: "text", text: "Keep this message" }] },
  };
  events[2] = { seq: 2, type: "assistant/message", surfaceOp: "append", data: { message: { content: [{ type: "text", text: "answer" }] } } };
  events[3] = {
    seq: 3,
    type: "user/message",
    surfaceOp: "append",
    data: { id: "u2", source: { kind: "user" }, content: [{ type: "text", text: "Rewind me" }] },
  };
  events[4] = { seq: 4, type: "assistant/message", surfaceOp: "append", data: { message: { content: [{ type: "text", text: "later answer" }] } } };
  events[5] = { seq: 5, type: "turn/end", turn: 1, data: { turn: 1, reason: { kind: "completed" } } };
  events[6] = { seq: 6, type: "step/end", turn: 1, step: 1, data: {} };
  const agent = {
    session: { id: "session-4" },
    status: "idle",
    inbox: { nextTurn: [], nextStep: [] },
    runMaintenance: async (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal),
    sessionRefs: undefined,
  };
  Object.assign(agent, {
    session: {
      id: "session-4",
      snapshotEvents: () => events,
      surface: { nodes: [1, 2, 3, 4] },
      append: (type: string, message: unknown, options: unknown) => {
        appended.push({ type, message, options });
        return { seq: 7, type, data: message };
      },
    },
  });
  await (fake.handlers("agent/created")[0] as (arg: unknown) => Promise<void>)({ agent });

  writeFileSync(join(rewindRequestDir, "rewind-ok.json"), JSON.stringify({
    kind: "rewind",
    requestId: "rewind-ok",
    sessionId: "session-4",
    messageId: "u1",
  }));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const ok = JSON.parse(readFileSync(join(rewindResponseDir, "rewind-ok.json"), "utf8"));
  assert.equal(ok.ok, true);
  assert.equal(ok.result.messageId, "u1");
  assert.match(ok.result.summary, /Keep this message/);
  assert.equal(appended.length, 1);
  const marker = appended[0] as { type: string; options: { surfaceOp: { op: string; startSeq: number; endSeq: number }; sourceEventSeqs: number[] } };
  assert.equal(marker.type, "user/message");
  assert.deepEqual(marker.options.surfaceOp, { op: "replace", startSeq: 2, endSeq: 4 });
  assert.deepEqual(marker.options.sourceEventSeqs, [2, 3, 4]);

  // A busy agent and an unsupportable transcript both fail closed.
  (agent as unknown as { status: string }).status = "running";
  writeFileSync(join(rewindRequestDir, "rewind-busy.json"), JSON.stringify({
    kind: "rewind",
    requestId: "rewind-busy",
    sessionId: "session-4",
    back: 1,
  }));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const busy = JSON.parse(readFileSync(join(rewindResponseDir, "rewind-busy.json"), "utf8"));
  assert.equal(busy.ok, false);
  assert.match(busy.error, /忙碌/);

  (agent as unknown as { status: string }).status = "idle";
  events[4] = { seq: 4, type: "job/registered", turn: 1, data: {} };
  writeFileSync(join(rewindRequestDir, "rewind-plain.json"), JSON.stringify({
    kind: "rewind",
    requestId: "rewind-plain",
    sessionId: "session-4",
    messageId: "u1",
  }));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const plain = JSON.parse(readFileSync(join(rewindResponseDir, "rewind-plain.json"), "utf8"));
  assert.equal(plain.ok, false);
  assert.match(plain.error, /不支持在此处回退/);
  events[4] = { seq: 4, type: "assistant/message", surfaceOp: "append", data: { message: { content: [{ type: "text", text: "later answer" }] } } };
});

test("withdrawing a message shadows it with everything after it, and locate reports where its turn starts", async () => {
  const withdrawRequestDir = join(home, "withdraw-requests");
  const withdrawResponseDir = join(home, "withdraw-responses");
  mkdirSync(withdrawRequestDir, { recursive: true });
  mkdirSync(withdrawResponseDir, { recursive: true });
  const previousRequestDir = process.env.DSH_BRIDGE_REQUEST_DIR;
  const previousResponseDir = process.env.DSH_BRIDGE_RESPONSE_DIR;
  process.env.DSH_BRIDGE_REQUEST_DIR = withdrawRequestDir;
  process.env.DSH_BRIDGE_RESPONSE_DIR = withdrawResponseDir;
  const bridgePath = await generatedBridgePath();
  const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}`) as {
    apply(ctx: unknown): void;
  };
  process.env.DSH_BRIDGE_REQUEST_DIR = previousRequestDir;
  process.env.DSH_BRIDGE_RESPONSE_DIR = previousResponseDir;
  const fake = fakeContext();
  (fake.ctx as { sessions?: unknown }).sessions = { flush: async () => true };
  bridge.apply(fake.ctx);

  const appended: Array<{ surfaceOp: { startSeq: number; endSeq: number }; sourceEventSeqs: number[] }> = [];
  const message = (seq: number, id: string) => ({
    seq,
    type: "user/message",
    surfaceOp: "append",
    data: { id, source: { kind: "user" }, content: [{ type: "text", text: `message ${id}` }] },
  });
  const answer = (seq: number) => ({
    seq,
    type: "assistant/message",
    surfaceOp: "append",
    data: { message: { content: [{ type: "text", text: "answer" }] } },
  });
  const events: Array<Record<string, unknown>> = [
    { seq: 0, type: "turn/start", data: { turn: 1 } },
    message(1, "u1"),
    answer(2),
    message(3, "u2"),
    answer(4),
    { seq: 5, type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
    { seq: 6, type: "step/end", data: { turn: 1, step: 1 } },
  ];
  const agent = {
    session: { id: "session-6" },
    status: "idle",
    inbox: { nextTurn: [], nextStep: [] },
    runMaintenance: async (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal),
  };
  Object.assign(agent, {
    session: {
      id: "session-6",
      snapshotEvents: () => events,
      append: (_type: string, _message: unknown, options: unknown) => {
        appended.push(options as never);
        return { seq: 7 };
      },
    },
  });
  await (fake.handlers("agent/created")[0] as (arg: unknown) => Promise<void>)({ agent });

  const ask = async (request: Record<string, unknown>) => {
    const requestId = String(request.requestId);
    const responsePath = join(withdrawResponseDir, `${requestId}.json`);
    writeFileSync(join(withdrawRequestDir, `${requestId}.json`), JSON.stringify(request));
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        const response = JSON.parse(readFileSync(responsePath, "utf8"));
        rmSync(responsePath, { force: true });
        return response as { ok: boolean; result?: Record<string, unknown>; error?: string };
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    return assert.fail(`no bridge response for ${requestId}`);
  };

  // The later message goes with its own reply; the first one stays.
  const later = await ask({ kind: "rewind", requestId: "drop-later", sessionId: "session-6", messageId: "u2", drop: true });
  assert.equal(later.ok, true);
  assert.deepEqual(later.result, {
    messageId: "u2",
    cut: 2,
    summary: "message u2",
    first: 3,
    last: 4,
  });
  assert.deepEqual(appended.at(-1)?.surfaceOp, { op: "replace", startSeq: 3, endSeq: 4 });
  assert.deepEqual(appended.at(-1)?.sourceEventSeqs, [3, 4]);

  // The first message can be withdrawn too: the marker replaces the whole
  // conversation up to that point.
  const first = await ask({ kind: "rewind", requestId: "drop-first", sessionId: "session-6", messageId: "u1", drop: true });
  assert.deepEqual(first.result, { messageId: "u1", cut: 0, summary: "message u1", first: 1, last: 4 });
  assert.deepEqual(appended.at(-1)?.surfaceOp, { op: "replace", startSeq: 1, endSeq: 4 });

  // locate is the read-only half, for reverting files without a rewind: it
  // names the event before the message, which is where its turn starts.
  const located = await ask({ kind: "locate", requestId: "locate-u2", sessionId: "session-6", messageId: "u2" });
  assert.deepEqual(located, { ok: true, result: { cut: 2 } });
  assert.equal(appended.length, 2, "locating appends nothing");

  const missing = await ask({ kind: "locate", requestId: "locate-missing", sessionId: "session-6", messageId: "gone" });
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /找不到这条消息/);

  (agent as unknown as { status: string }).status = "running";
  const busy = await ask({ kind: "locate", requestId: "locate-busy", sessionId: "session-6", messageId: "u2" });
  assert.equal(busy.ok, false);
  assert.match(busy.error ?? "", /忙碌/);
  (agent as unknown as { status: string }).status = "idle";

  // Withdrawing u2 left a marker that replaced it with its reply. A rewind
  // reaching back past that marker must name it as well: dsh requires a
  // replace to list every surface node it shadows, and the marker is one.
  const marker = (seq: number, startSeq: number, endSeq: number) => ({
    seq,
    type: "user/message",
    surfaceOp: { op: "replace", startSeq, endSeq },
    data: { id: `paseo-rewind-${seq}`, source: { kind: "paseo-rewind" }, content: [] },
  });
  events.splice(0, events.length,
    { seq: 0, type: "turn/start", data: { turn: 1 } },
    message(1, "u1"), answer(2), message(3, "u2"), answer(4), marker(5, 3, 4), message(6, "u3"), answer(7),
  );
  const across = await ask({ kind: "rewind", requestId: "drop-across", sessionId: "session-6", messageId: "u1", drop: true });
  assert.deepEqual(across.result, { messageId: "u1", cut: 0, summary: "message u1", first: 1, last: 7 });
  assert.deepEqual(appended.at(-1)?.surfaceOp, { op: "replace", startSeq: 1, endSeq: 7 });
  assert.deepEqual(appended.at(-1)?.sourceEventSeqs, [1, 2, 5, 6, 7]);
  const withdrawn = await ask({ kind: "rewind", requestId: "drop-withdrawn", sessionId: "session-6", messageId: "u2", drop: true });
  assert.equal(withdrawn.ok, false, "a withdrawn message is gone from dsh's context and cannot be targeted again");

  // The slash command's keep-and-trim starts its span at a marker too when
  // the kept message's reply is the part an earlier rewind already replaced.
  events.splice(0, events.length,
    { seq: 0, type: "turn/start", data: { turn: 1 } },
    message(1, "u1"), answer(2), message(3, "u2"), answer(4), marker(5, 4, 4), message(6, "u3"), answer(7),
  );
  const keep = await ask({ kind: "rewind", requestId: "keep-u2", sessionId: "session-6", messageId: "u2" });
  assert.deepEqual(keep.result, { messageId: "u2", cut: 3, summary: "message u2", first: 5, last: 7 });
  assert.deepEqual(appended.at(-1)?.sourceEventSeqs, [5, 6, 7]);
});

test("a timed-out dsh question emits question-cancelled", async () => {
  const bridgePath = await generatedBridgePath();
  const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}`) as {
    apply(ctx: unknown): void;
  };
  const fake = fakeContext();
  bridge.apply(fake.ctx);
  const agent = { session: { id: "session-5" }, ctx: {} };
  await (fake.handlers("agent/created")[0] as (arg: unknown) => Promise<void>)({ agent });

  const controller = new AbortController();
  controller.abort();
  const handler = fake.handlers("user-questions/request")[0] as (
    request: unknown,
    next: () => Promise<unknown>,
  ) => Promise<unknown>;
  await assert.rejects(
    handler({ agent, questions: [], signal: controller.signal }, async () => undefined),
    /cancelled/,
  );
  const cancelled = readEvents().find((event) => event.kind === "question-cancelled");
  assert.ok(cancelled, "the cancellation is mirrored so the connector can dismiss the form");
});

/** Poll until `read` yields a value; fails the test with `what` after 3s. */
async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return assert.fail(`timed out waiting for ${what}`);
}

test("the bridge mirrors Agent Teams and saves Paseo's toggle through dsh's agentTeams", async (t) => {
  // Every bridge this file started still polls the shared request directory,
  // so this one talks over directories of its own.
  const teamRequestDir = join(home, "bridge-requests-team");
  const teamResponseDir = join(home, "bridge-responses-team");
  const catalogFile = join(home, "bridge-catalog.json");
  mkdirSync(teamRequestDir, { recursive: true });
  mkdirSync(teamResponseDir, { recursive: true });
  process.env.DSH_BRIDGE_REQUEST_DIR = teamRequestDir;
  process.env.DSH_BRIDGE_RESPONSE_DIR = teamResponseDir;
  process.env.DSH_PERMISSION_CATALOG_FILE = catalogFile;
  t.after(() => {
    process.env.DSH_BRIDGE_REQUEST_DIR = requestDir;
    process.env.DSH_BRIDGE_RESPONSE_DIR = responseDir;
    delete process.env.DSH_PERMISSION_CATALOG_FILE;
  });
  const responseOf = (requestId: string): Record<string, unknown> | undefined => {
    try {
      return JSON.parse(readFileSync(join(teamResponseDir, `${requestId}.json`), "utf8")) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  };
  const ask = (request: Record<string, unknown>) =>
    writeFileSync(join(process.env.DSH_BRIDGE_REQUEST_DIR ?? teamRequestDir, `${String(request.requestId)}.json`), JSON.stringify(request));
  const bridgePath = await generatedBridgePath();
  const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}`) as {
    apply(ctx: unknown): void;
  };
  // dsh keeps one selection per tree: a descendant reads its root's.
  let mode = false;
  let refuseWrites = false;
  const setCalls: Array<[string, boolean]> = [];
  const listed: Record<string, unknown>[] = [];
  const team = {
    isEnabled: () => mode,
    setEnabled: async (agent: { session: { id: string } }, value: boolean) => {
      if (refuseWrites) throw new Error("flush failed");
      setCalls.push([agent.session.id, value]);
      mode = value;
    },
    listTasks: () => listed,
  };
  const fake = fakeContext(team);
  bridge.apply(fake.ctx);
  const create = (agent: unknown) =>
    (fake.handlers("agent/created")[0] as (arg: unknown) => Promise<void>)({ agent });
  const agent = { session: { id: "session-team", header: { id: "session-team" } }, ctx: {} };
  await create(agent);
  await create({ session: { id: "child-1", header: { id: "child-1", origin: "subagent" } }, ctx: {} });
  const catalog = () => JSON.parse(readFileSync(catalogFile, "utf8")) as { agentTeam?: unknown };
  assert.deepEqual(catalog().agentTeam, { available: true, sessions: {} });

  // Paseo's toggle is dsh's own setEnabled on the root agent, and the answer
  // reports what the session now runs with.
  ask({ kind: "team-mode", requestId: "team-on", sessionId: "session-team", enabled: true });
  assert.deepEqual(await until(() => responseOf("team-on"), "the toggle's answer"), {
    ok: true,
    result: { available: true, enabled: true },
  });
  assert.deepEqual(setCalls, [["session-team", true]]);
  assert.deepEqual(
    catalog().agentTeam,
    { available: true, sessions: { "session-team": true } },
    "only the root's selection is reported; a descendant shares it",
  );

  const snapshot = {
    id: "task-1",
    revision: 1,
    subject: "审查差异",
    description: "检查改动",
    status: "pending",
    blockedBy: [],
    writeScopes: ["src/"],
  };
  listed.push(snapshot);
  ask({ kind: "team-state", requestId: "team-look", sessionId: "session-team" });
  assert.deepEqual(await until(() => responseOf("team-look"), "the state's answer"), {
    ok: true,
    result: { available: true, enabled: true, tasks: [snapshot] },
  });

  // What dsh writes to the root session's log reaches the connector raw.
  fake.emit("session/event", { header: { id: "session-team" } }, { type: "team/mode", seq: 9, data: { enabled: true } });
  fake.emit("session/event", { header: { id: "session-team" } }, {
    type: "team/task",
    data: { version: 2, teamId: "session-team", task: snapshot },
  });
  const events = readEvents();
  assert.deepEqual(events.find((event) => event.kind === "team-mode")?.data, { enabled: true, seq: 9 });
  assert.deepEqual(events.find((event) => event.kind === "team-task")?.data, { task: snapshot });

  // dsh's own refusal (here a failed flush) is passed on unanswered as success.
  refuseWrites = true;
  ask({ kind: "team-mode", requestId: "team-off", sessionId: "session-team", enabled: false });
  assert.deepEqual(await until(() => responseOf("team-off"), "the refused toggle's answer"), {
    ok: false,
    error: "flush failed",
  });

  // A dsh without the service loads the same bridge and says so. Its
  // directories are its own: the bridge above still polls the first pair.
  const bareRequestDir = join(home, "bridge-requests-bare");
  const bareResponseDir = join(home, "bridge-responses-bare");
  mkdirSync(bareRequestDir, { recursive: true });
  mkdirSync(bareResponseDir, { recursive: true });
  process.env.DSH_BRIDGE_REQUEST_DIR = bareRequestDir;
  process.env.DSH_BRIDGE_RESPONSE_DIR = bareResponseDir;
  const bare = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}-bare`) as {
    apply(ctx: unknown): void;
  };
  bare.apply(fakeContext().ctx);
  assert.deepEqual(
    await until(() => {
      const report = catalog().agentTeam as { available?: boolean } | undefined;
      return report?.available === false ? report : undefined;
    }, "the bare bridge's catalog"),
    { available: false },
  );
  ask({ kind: "team-mode", requestId: "team-missing", sessionId: "session-team", enabled: true });
  const bareAnswer = (requestId: string) => {
    try {
      return JSON.parse(readFileSync(join(bareResponseDir, `${requestId}.json`), "utf8")) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  };
  assert.deepEqual(await until(() => bareAnswer("team-missing"), "the missing service's answer"), {
    ok: false,
    error: "当前 dsh 配置未提供智能体团队",
  });
  ask({ kind: "team-state", requestId: "team-none", sessionId: "session-team" });
  assert.deepEqual(await until(() => bareAnswer("team-none"), "the missing service's state"), {
    ok: true,
    result: { available: false, enabled: false, tasks: [] },
  });
});

test("the bridge shadows switched-off skills, takes a session's Skill tool away, and follows the list file", async (t) => {
  // Directories and a list file of its own: the bridges above still poll theirs.
  const skillsRequestDir = join(home, "bridge-requests-skills");
  const skillsResponseDir = join(home, "bridge-responses-skills");
  const skillsFile = join(home, "skills-list.json");
  const skillsCatalog = join(home, "skills-catalog.json");
  mkdirSync(skillsRequestDir, { recursive: true });
  mkdirSync(skillsResponseDir, { recursive: true });
  const setList = (disabled: string[]) =>
    writeFileSync(skillsFile, JSON.stringify({ version: 1, disabled, known: {} }));
  setList([]);
  const previous = {
    requests: process.env.DSH_BRIDGE_REQUEST_DIR,
    responses: process.env.DSH_BRIDGE_RESPONSE_DIR,
    list: process.env.DSH_SKILLS_FILE,
    catalog: process.env.DSH_SKILLS_CATALOG_FILE,
    inject: process.env.DSH_SKILLS_INJECT,
  };
  process.env.DSH_BRIDGE_REQUEST_DIR = skillsRequestDir;
  process.env.DSH_BRIDGE_RESPONSE_DIR = skillsResponseDir;
  process.env.DSH_SKILLS_FILE = skillsFile;
  process.env.DSH_SKILLS_CATALOG_FILE = skillsCatalog;
  t.after(() => {
    process.env.DSH_BRIDGE_REQUEST_DIR = previous.requests;
    process.env.DSH_BRIDGE_RESPONSE_DIR = previous.responses;
    if (previous.list === undefined) delete process.env.DSH_SKILLS_FILE;
    else process.env.DSH_SKILLS_FILE = previous.list;
    if (previous.catalog === undefined) delete process.env.DSH_SKILLS_CATALOG_FILE;
    else process.env.DSH_SKILLS_CATALOG_FILE = previous.catalog;
    if (previous.inject === undefined) delete process.env.DSH_SKILLS_INJECT;
    else process.env.DSH_SKILLS_INJECT = previous.inject;
  });
  /** What the bridge published of each root agent's skills as it created it. */
  const published = (): Record<string, unknown> =>
    (JSON.parse(readFileSync(skillsCatalog, "utf8")) as { sessions: Record<string, unknown> }).sessions;
  const responseOf = (requestId: string): Record<string, unknown> | undefined => {
    try {
      return JSON.parse(readFileSync(join(skillsResponseDir, `${requestId}.json`), "utf8")) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  };
  const ask = (request: Record<string, unknown>) =>
    writeFileSync(join(skillsRequestDir, `${String(request.requestId)}.json`), JSON.stringify(request));
  const skillsChanges = () => readEvents().filter((event) => event.kind === "skills-change");

  // A stand-in for dsh's registries: one layer of three skills, the layer of
  // each agent the bridge's shadows land in, and a tool registry dsh restricts.
  const layer = [
    { name: "lark-doc", description: "Docs.", source: "user-agents", path: "/home/u/.agents/skills/lark-doc/SKILL.md" },
    { name: "lark-mail", description: "Mail.", source: "user-agents", path: "/home/u/.agents/skills/lark-mail/SKILL.md" },
    { name: "project-tool", description: "Ours.", source: "project-agents", path: "/tmp/.agents/skills/project-tool/SKILL.md" },
  ];
  const invocable = { modelInvocable: true, userInvocable: true };
  const shadows = new Map<string, Map<string, Record<string, unknown>>>();
  const denied = new Set<string>();
  const restrictCalls: Array<[string, { deny: string[] }]> = [];
  const registrations: Array<{ sessionId: string; entry: Record<string, unknown>; disposed: boolean }> = [];
  const warnings: unknown[][] = [];
  let restrictRefused = false;
  let registerFails = false;
  let noSkillTool = false;
  // Holds one agent's skill listing, so an application can be caught in flight.
  let listGate: { sessionId: string; released: Promise<void> } | undefined;
  const agentOf = (id: string, header: Record<string, unknown> = {}) => ({
    session: { id, header: { id, ...header } },
    ctx: {
      get: (name: string) => name === "skills" ? {
        // dsh lists the winning entry of each name; the nearest layer wins outright.
        list: async () => {
          if (listGate?.sessionId === id) await listGate.released;
          return layer.map((entry) => ({ ...entry, invocation: invocable }));
        },
        snapshot: async () => ({
          complete: true,
          skills: layer.map((entry) => {
            const shadow = shadows.get(id)?.get(entry.name);
            return shadow
              ? { ...shadow, provider: "runtime", invocation: { modelInvocable: false, userInvocable: false } }
              : { ...entry, invocation: invocable };
          }),
        }),
        register: (entry: Record<string, unknown>) => {
          if (registerFails) throw new Error("registry closed");
          const mine = shadows.get(id) ?? new Map();
          shadows.set(id, mine);
          mine.set(String(entry.name), entry);
          const record = { sessionId: id, entry, disposed: false };
          registrations.push(record);
          return () => {
            record.disposed = true;
            mine.delete(String(entry.name));
          };
        },
      } : name === "tools" ? {
        get: (name: string) => name === "skill" && !noSkillTool && !denied.has(id) ? { name } : undefined,
        restrict: (filter: { deny: string[] }) => {
          restrictCalls.push([id, filter]);
          if (restrictRefused) throw new Error("scope-local tool cannot be restricted");
          denied.add(id);
          return () => denied.delete(id);
        },
      } : undefined,
    },
  });
  const bridgePath = await generatedBridgePath();
  const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}-skills`) as { apply(ctx: unknown): void };
  const fake = fakeContext();
  fake.ctx.logger = { warn: (...args: unknown[]) => warnings.push(args) };
  bridge.apply(fake.ctx);
  const create = (agent: unknown) =>
    (fake.handlers("agent/created")[0] as (arg: unknown) => Promise<void>)({ agent });
  const session = "session-skills";
  await create(agentOf(session));
  // An empty list leaves the registry alone.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual([registrations, restrictCalls, skillsChanges()], [[], [], []]);

  // A changed list reaches the agent within a poll, as a shadow in its own layer.
  setList(["lark-doc"]);
  const change = await until(() => skillsChanges()[0], "the skills-change event");
  assert.deepEqual([change.kind, change.sessionId, change.data], ["skills-change", session, { seq: 1, disabled: ["lark-doc"] }]);
  assert.deepEqual(registrations.map(({ sessionId: id, entry, disposed }) => [id, entry, disposed]), [[
    session,
    {
      name: "lark-doc",
      description: "Docs.",
      source: "user-agents",
      path: "/home/u/.agents/skills/lark-doc/SKILL.md",
      content: "This skill is switched off in Paseo.",
      invocation: { modelInvocable: false, userInvocable: false },
    },
    false,
  ]]);
  const listed = (modelInvocable: Record<string, boolean>) => layer.map((entry) => ({
    ...entry,
    modelInvocable: modelInvocable[entry.name] ?? true,
    userInvocable: modelInvocable[entry.name] ?? true,
  }));
  const answer = (injected: boolean, skills: ReturnType<typeof listed>) => ({ ok: true, result: { available: true, injected, skills } });

  ask({ kind: "skills-state", requestId: "look-1", sessionId: session });
  assert.deepEqual(await until(() => responseOf("look-1"), "the state's answer"),
    answer(true, listed({ "lark-doc": false })));

  // Paseo's 注入 Skills switch takes the session's Skill tool away, and puts it back.
  ask({ kind: "skills-state", requestId: "off-1", sessionId: session, inject: false });
  assert.deepEqual(await until(() => responseOf("off-1"), "the switched-off answer"), answer(false, listed({ "lark-doc": false })));
  assert.deepEqual([restrictCalls, denied.has(session)], [[[session, { deny: ["skill"] }]], true]);
  // The tool gone is not the catalog gone: dsh's catalog listener reaches an
  // agent whose scope restricts the tool, so every skill the agent resolves
  // is shadowed as withheld with it. The list still reads each skill's own
  // switch, and says with `injected` that the session offers none.
  assert.deepEqual(registrations.slice(-2).map(({ entry, disposed }) => [entry.name, entry.content, disposed]), [
    ["lark-mail", "This session injects no skills in Paseo.", false],
    ["project-tool", "This session injects no skills in Paseo.", false],
  ]);
  ask({ kind: "skills-state", requestId: "off-2", sessionId: session, inject: false });
  await until(() => responseOf("off-2"), "the second switched-off answer");
  assert.equal(restrictCalls.length, 1, "switching off what is off restricts nothing again");
  ask({ kind: "skills-state", requestId: "on-1", sessionId: session, inject: true });
  assert.deepEqual(await until(() => responseOf("on-1"), "the switched-on answer"), answer(true, listed({ "lark-doc": false })));
  assert.equal(denied.size, 0);
  assert.equal(restrictCalls.length, 1);
  assert.deepEqual(registrations.slice(-2).map(({ entry, disposed }) => [entry.name, disposed]), [["lark-mail", true], ["project-tool", true]],
    "and the withheld shadows go with the tool's return");

  // A request naming the list applies it before it answers: lark-doc's shadow
  // goes, lark-mail's is added. The connector writes the list before it asks,
  // so the asking session is told here, and the poll has nothing left to say.
  ask({ kind: "skills-state", requestId: "list-1", sessionId: session, disabled: ["lark-mail"] });
  assert.deepEqual(await until(() => responseOf("list-1"), "the list's answer"), answer(true, listed({ "lark-mail": false })));
  const shadowsOf = (id: string) => registrations.filter(({ sessionId, disposed }) => sessionId === id && !disposed).map(({ entry }) => entry.name);
  assert.deepEqual(shadowsOf(session), ["lark-mail"], "lark-doc's shadow goes, lark-mail's is added");
  const requested = skillsChanges()[1];
  assert.deepEqual([requested.kind, requested.sessionId, requested.data], ["skills-change", session, { seq: 2, disabled: ["lark-mail"] }]);

  // A subagent starts where its parent is: the list is applied to it, and a
  // parent that injects no skills keeps its whole tree free of them. The file
  // says what the request above applied, as it does when the connector asks.
  ask({ kind: "skills-state", requestId: "off-3", sessionId: session, inject: false });
  await until(() => responseOf("off-3"), "the third switched-off answer");
  setList(["lark-mail"]);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(skillsChanges().length, 2, "a list the session already runs with is not announced again");
  const child = agentOf("child-skills", { origin: "subagent", parentSession: session });
  await create(child);
  assert.equal(denied.has("child-skills"), true, "the child's Skill tool is taken away with the parent's");
  assert.ok(registrations.some(({ sessionId: id, entry }) => id === "child-skills" && entry.name === "lark-mail"));
  // It resolves what its parent does: each is withheld there, lark-mail as switched off.
  assert.deepEqual(
    registrations.filter(({ sessionId: id, disposed }) => id === "child-skills" && !disposed)
      .map(({ entry }) => [entry.name, entry.content === "This skill is switched off in Paseo."]),
    [["lark-doc", false], ["lark-mail", true], ["project-tool", false]],
  );
  await create(agentOf("grandchild-skills", { origin: "subagent", parentSession: "child-skills" }));
  assert.equal(denied.has("grandchild-skills"), true, "and its child's in turn");
  // Each root agent's skills were published as it was created, with the state
  // it started with; a subagent publishes nothing of its own. What changed
  // since is the connector's to know: it made the change.
  assert.deepEqual(published(), {
    [session]: { available: true, injected: true, skills: listed({}) },
  });
  // Another session shares the list, and only the list. Opening it is no
  // change: the list it already runs with, asked for again, announces nothing.
  await create(agentOf("session-other"));
  assert.equal(denied.has("session-other"), false);
  assert.ok(registrations.some(({ sessionId: id, entry }) => id === "session-other" && entry.name === "lark-mail"));
  ask({ kind: "skills-state", requestId: "open-1", sessionId: "session-other", disabled: ["lark-mail"] });
  await until(() => responseOf("open-1"), "the opened session's answer");
  assert.equal(skillsChanges().length, 2);

  // dsh refusing to restrict fails the request and leaves the session as it was.
  restrictRefused = true;
  ask({ kind: "skills-state", requestId: "refused", sessionId: "session-other", inject: false });
  assert.deepEqual(await until(() => responseOf("refused"), "the refused answer"), {
    ok: false,
    error: "scope-local tool cannot be restricted",
  });
  ask({ kind: "skills-state", requestId: "after-refusal", sessionId: "session-other" });
  assert.equal(((await until(() => responseOf("after-refusal"), "the answer after the refusal")).result as { injected: boolean }).injected, true);
  restrictRefused = false;

  // A session whose dsh has no Skill tool has nothing to switch.
  noSkillTool = true;
  ask({ kind: "skills-state", requestId: "no-tool", sessionId: "session-other" });
  const bare = (await until(() => responseOf("no-tool"), "the answer without a tool")).result as { available: boolean };
  assert.equal(bare.available, false);
  noSkillTool = false;

  // Two applications can overlap: the list an agent gets at creation is
  // still waiting for its skill listing when the skill is switched back on
  // and a request applies the newer list. The newer list wins: the shadow
  // the first application registers is taken away again, instead of landing
  // on a skill the list says is on.
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  listGate = { sessionId: "session-race", released };
  const creating = create(agentOf("session-race"));
  await new Promise((resolve) => setTimeout(resolve, 150));
  setList([]);
  ask({ kind: "skills-state", requestId: "race-1", sessionId: "session-race", disabled: [] });
  await new Promise((resolve) => setTimeout(resolve, 150));
  release();
  await creating;
  assert.deepEqual(await until(() => responseOf("race-1"), "the newer list's answer"), answer(true, listed({})));
  const racers = () => registrations.filter(({ sessionId }) => sessionId === "session-race");
  assert.deepEqual(racers().map(({ entry, disposed }) => [entry.name, disposed]), [["lark-mail", true]]);
  const raceChanges = skillsChanges().filter((event) => event.sessionId === "session-race");
  assert.deepEqual(raceChanges.map((event) => (event.data as { disabled?: unknown }).disabled), [[]], "taking the shadow away is announced once");
  listGate = undefined;
  setList(["lark-mail"]);
  await new Promise((resolve) => setTimeout(resolve, 250));

  // A process started for a session Paseo saved with Skills switched off
  // starts that way, without a request, and publishes it.
  process.env.DSH_SKILLS_INJECT = "false";
  await create(agentOf("session-saved-off"));
  delete process.env.DSH_SKILLS_INJECT;
  assert.equal(denied.has("session-saved-off"), true, "started with its Skill tool taken away");
  await create(agentOf("child-saved-off", { origin: "subagent", parentSession: "session-saved-off" }));
  assert.equal(denied.has("child-saved-off"), true, "and its child starts there too");
  assert.deepEqual(Object.keys(published()), [session, "session-other", "session-race", "session-saved-off"], "root agents only");
  assert.deepEqual(published()["session-saved-off"], { available: true, injected: false, skills: listed({ "lark-mail": false }) });
  assert.deepEqual(
    registrations.filter(({ sessionId: id, disposed }) => id === "session-saved-off" && !disposed)
      .map(({ entry }) => [entry.name, entry.content === "This skill is switched off in Paseo."]),
    [["lark-doc", false], ["lark-mail", true], ["project-tool", false]],
    "every skill it resolves is shadowed, while the published list keeps each skill's own switch",
  );
  await create(agentOf("session-saved-on"));
  assert.equal(denied.has("session-saved-on"), false);
  assert.deepEqual(published()["session-saved-on"], { available: true, injected: true, skills: listed({ "lark-mail": false }) });

  // A registry that fails never keeps an agent from starting, nor a later
  // change from passing: nothing is announced, and the log says which session.
  registerFails = true;
  await create(agentOf("session-late"));
  const warnedFor = () => warnings
    .filter((args) => args[0] === "paseo-dsh: skills could not be applied")
    .map((args) => (args[1] as { sessionId: string }).sessionId);
  assert.deepEqual(warnedFor(), ["session-late"]);
  const announced = skillsChanges().length;
  setList(["lark-doc", "lark-mail", "project-tool"]);
  await until(() => warnedFor().includes("session-other") ? true : undefined, "the poll's warning");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(skillsChanges().length, announced, "a change that could not be applied is announced nowhere");
});

test("a session that injects no skills shadows every skill it resolves: as it is created, before each step, and again when the list takes one over", async (t) => {
  // Directories and a list file of its own: the bridges above still poll theirs.
  const withheldRequestDir = join(home, "bridge-requests-withheld");
  const withheldResponseDir = join(home, "bridge-responses-withheld");
  const withheldFile = join(home, "skills-withheld.json");
  mkdirSync(withheldRequestDir, { recursive: true });
  mkdirSync(withheldResponseDir, { recursive: true });
  const setList = (disabled: string[]) =>
    writeFileSync(withheldFile, JSON.stringify({ version: 1, disabled, known: {} }));
  setList([]);
  const previous = {
    requests: process.env.DSH_BRIDGE_REQUEST_DIR,
    responses: process.env.DSH_BRIDGE_RESPONSE_DIR,
    list: process.env.DSH_SKILLS_FILE,
  };
  process.env.DSH_BRIDGE_REQUEST_DIR = withheldRequestDir;
  process.env.DSH_BRIDGE_RESPONSE_DIR = withheldResponseDir;
  process.env.DSH_SKILLS_FILE = withheldFile;
  t.after(() => {
    process.env.DSH_BRIDGE_REQUEST_DIR = previous.requests;
    process.env.DSH_BRIDGE_RESPONSE_DIR = previous.responses;
    process.env.DSH_SKILLS_FILE = previous.list;
  });
  const skillsChanges = (sessionId: string) => readEvents().filter((event) => event.kind === "skills-change" && event.sessionId === sessionId);

  // A stand-in for dsh's registries: one layer of skills, the layer of each
  // agent the bridge's shadows land in, and a tool registry dsh restricts.
  const layer = [
    { name: "lark-doc", description: "Docs.", source: "user-agents", path: "/home/u/.agents/skills/lark-doc/SKILL.md" },
    { name: "lark-mail", description: "Mail.", source: "user-agents", path: "/home/u/.agents/skills/lark-mail/SKILL.md" },
  ];
  const skill = (name: string) => ({ name, description: `${name}.`, source: "project-agents", path: `/tmp/.agents/skills/${name}/SKILL.md` });
  const shadows = new Map<string, Map<string, Record<string, unknown>>>();
  const registrations: Array<{ sessionId: string; name: string; switchedOff: boolean; disposed: boolean }> = [];
  const agentOf = (id: string) => ({
    session: { id, header: { id } },
    ctx: {
      get: (name: string) => name === "skills" ? {
        list: async () => layer.map((entry) => ({ ...entry })),
        snapshot: async () => ({
          complete: true,
          skills: layer.map((entry) => ({
            ...entry,
            invocation: shadows.get(id)?.has(entry.name) ? { modelInvocable: false, userInvocable: false } : { modelInvocable: true, userInvocable: true },
          })),
        }),
        register: (entry: Record<string, unknown>) => {
          const mine = shadows.get(id) ?? new Map();
          shadows.set(id, mine);
          mine.set(String(entry.name), entry);
          const record = {
            sessionId: id,
            name: String(entry.name),
            switchedOff: entry.content === "This skill is switched off in Paseo.",
            disposed: false,
          };
          registrations.push(record);
          return () => {
            record.disposed = true;
            mine.delete(String(entry.name));
          };
        },
      } : name === "tools" ? {
        get: (tool: string) => tool === "skill" ? { name: tool } : undefined,
        restrict: () => () => undefined,
      } : undefined,
    },
  });
  const bridgePath = await generatedBridgePath();
  const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}-withheld`) as { apply(ctx: unknown): void };
  const fake = fakeContext();
  bridge.apply(fake.ctx);
  const create = (agent: unknown) =>
    (fake.handlers("agent/created")[0] as (arg: unknown) => Promise<void>)({ agent });
  const step = (agent: unknown) =>
    (fake.handlers("agent/pre-step")[0] as (arg: unknown, next: () => Promise<unknown>) => Promise<unknown>)({ agent }, async () => ({ kind: "proceed" }));
  /** Every registration of a session's shadows so far, in order. */
  const shadowLog = (id: string) => registrations.filter(({ sessionId }) => sessionId === id)
    .map(({ name, switchedOff, disposed }) => [name, switchedOff ? "switched off" : "withheld", disposed]);

  // A process started for a session Paseo saved with Skills switched off
  // shadows every skill as withheld, without a request.
  const off = "session-withheld";
  process.env.DSH_SKILLS_INJECT = "false";
  await create(agentOf(off));
  delete process.env.DSH_SKILLS_INJECT;
  assert.deepEqual(shadowLog(off), [["lark-doc", "withheld", false], ["lark-mail", "withheld", false]]);

  // A skill its agent resolves only since, after a change of directory or an
  // install, is shadowed before the step's catalog is drawn from the registry.
  layer.push(skill("late-tool"));
  await step(agentOf(off));
  assert.deepEqual(shadowLog(off).slice(-1), [["late-tool", "withheld", false]]);

  // A session that injects skills lists nothing at a step.
  const on = "session-injecting";
  await create(agentOf(on));
  layer.push(skill("later-tool"));
  await step(agentOf(on));
  assert.deepEqual(registrations.filter(({ sessionId }) => sessionId === on), [], "nothing is shadowed for it");

  // The list takes a withheld skill over: it is registered again as switched
  // off, and the change is announced in both sessions as any other.
  setList(["late-tool"]);
  await until(() => skillsChanges(off)[0] && skillsChanges(on)[0] ? true : undefined, "both sessions' announcements");
  assert.deepEqual([skillsChanges(off)[0], skillsChanges(on)[0]].map((event) => (event.data as { disabled: unknown }).disabled), [["late-tool"], ["late-tool"]]);
  // The session that injects none shadowed the later skill as well, with the list.
  assert.deepEqual(shadowLog(off).slice(-2), [["late-tool", "switched off", false], ["later-tool", "withheld", false]]);
  assert.deepEqual(shadowLog(on), [["late-tool", "switched off", false]]);

  // The list lets go of it: withheld again where the session injects none,
  // and gone from the session that injects.
  setList([]);
  await until(() => skillsChanges(off)[1] && skillsChanges(on)[1] ? true : undefined, "both sessions' announcements");
  assert.deepEqual(shadowLog(off).filter(([name]) => name === "late-tool").at(-1), ["late-tool", "withheld", false]);
  assert.deepEqual(shadows.get(on)?.size ?? 0, 0, "the injecting session's shadow is gone");
});

// dsh 0.2.2 answers `subagent` with "started subagent <name>", a model-facing
// name such as agent-1. The child's Session id is in the v3 `subagent/catalog`
// event written just before that receipt, and in the `subagent/start` fact;
// the sidecar names the child by that id in both lifecycle events, which is
// the id the connector nests it under and finds its log by.
async function subagentBridge(sessionId: string) {
  const bridgePath = await generatedBridgePath();
  const bridge = await import(`${pathToFileURL(bridgePath).href}?v=${Date.now()}`) as {
    apply(ctx: unknown): void;
  };
  const fake = fakeContext();
  bridge.apply(fake.ctx);
  const session = { header: { id: sessionId } };
  return {
    call(callId: string, description: string) {
      fake.emit("session/event", session, {
        type: "tool/call",
        seq: 1,
        data: { callId, name: "subagent", arguments: JSON.stringify({ description, prompt: `Do the ${description}` }) },
      });
    },
    catalog(childId: string, name: string, label: string) {
      fake.emit("session/event", session, {
        type: "subagent/catalog",
        seq: 2,
        data: { version: 3, childId, childCreatedAt: 1797165900181, mode: "continuable", label, name },
      });
    },
    receipt(callId: string, name: string) {
      fake.emit("session/event", session, {
        type: "tool/result",
        seq: 3,
        data: { message: { toolCallId: callId, isError: false, content: [{ type: "text", text: `started subagent ${name}` }] } },
      });
    },
    start(childId: string) {
      fake.emit("subagent/start", { id: childId, provider: "spawn", parentSessionId: sessionId });
    },
    end(childId: string) {
      fake.emit("subagent/end", {
        id: childId,
        provider: "spawn",
        parentSessionId: sessionId,
        stopReason: "completed",
        lastAssistantMessage: [{ type: "text", text: "OK" }],
      });
    },
    /** This session's lifecycle events, as `[kind, childId]` pairs. */
    lifecycles: () => readEvents()
      .filter((event) => event.sessionId === sessionId && String(event.kind).startsWith("subagent-"))
      .map((event) => [event.kind, (event.data as { childId?: string }).childId]),
  };
}

test("a named subagent is announced and ended under its Session id", async () => {
  const dsh = await subagentBridge("session-named-subagent");
  // Activation, the catalog, then the receipt that carries only the name.
  dsh.call("call-1", "write pong");
  dsh.start("child-session-1");
  dsh.catalog("child-session-1", "agent-1", "write pong");
  dsh.receipt("call-1", "agent-1");
  assert.deepEqual(dsh.lifecycles(), [["subagent-start", "child-session-1"]]);
  const announced = readEvents().find((event) => event.sessionId === "session-named-subagent" && event.kind === "subagent-start");
  assert.deepEqual(announced?.data, { callId: "call-1", childId: "child-session-1", provider: "subagent", label: "write pong" });

  // The end hook reports the same Session id, which finds the delegation:
  // the end that never went out is what left a finished child "running".
  dsh.end("child-session-1");
  assert.deepEqual(dsh.lifecycles(), [
    ["subagent-start", "child-session-1"],
    ["subagent-end", "child-session-1"],
  ]);
  const ended = readEvents().find((event) => event.sessionId === "session-named-subagent" && event.kind === "subagent-end");
  assert.deepEqual(ended?.data, {
    callId: "call-1",
    childId: "child-session-1",
    provider: "spawn",
    label: "write pong",
    stopReason: "completed",
    output: "OK",
  });
});

test("a delegation mirrored before its catalog is still ended under its Session id", async () => {
  const dsh = await subagentBridge("session-reordered-subagent");
  dsh.call("call-1", "write pong");
  dsh.receipt("call-1", "agent-1");
  // Nothing had named the child yet, so it went out by its name alone.
  assert.deepEqual(dsh.lifecycles(), [["subagent-start", "agent-1"]]);

  // The catalog catches up and the hooks carry the Session id: the same
  // delegation is announced again under it and ended, never left dangling.
  dsh.catalog("child-session-2", "agent-1", "write pong");
  dsh.start("child-session-2");
  dsh.end("child-session-2");
  assert.deepEqual(dsh.lifecycles(), [
    ["subagent-start", "agent-1"],
    ["subagent-start", "child-session-2"],
    ["subagent-end", "child-session-2"],
  ]);
});

test("a start fact a catalogued delegation left behind is never claimed by a later one", async () => {
  const dsh = await subagentBridge("session-spent-fact");
  // The catalog names the first child, so the start fact it left is not
  // needed: it is spent all the same.
  dsh.call("call-1", "write pong");
  dsh.start("child-session-a");
  dsh.catalog("child-session-a", "agent-1", "write pong");
  dsh.receipt("call-1", "agent-1");
  // The second arrives the same way, minus its catalog for now, and must
  // take its own fact rather than the first child's.
  dsh.call("call-2", "write ping");
  dsh.start("child-session-b");
  dsh.receipt("call-2", "agent-2");
  assert.deepEqual(dsh.lifecycles(), [
    ["subagent-start", "child-session-a"],
    ["subagent-start", "child-session-b"],
  ]);
});

test("a delegation an earlier dsh names by Session id is announced as before", async () => {
  const dsh = await subagentBridge("session-unnamed-subagent");
  dsh.call("call-1", "write pong");
  dsh.start("child-session-3");
  dsh.receipt("call-1", "child-session-3");
  dsh.end("child-session-3");
  assert.deepEqual(dsh.lifecycles(), [
    ["subagent-start", "child-session-3"],
    ["subagent-end", "child-session-3"],
  ]);
});
