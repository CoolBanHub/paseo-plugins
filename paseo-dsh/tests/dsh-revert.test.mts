import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { DshRevertRegistry, DshRevertTarget } from "../server/dsh-acp.ts";
import { withDshHistoryReplay } from "../server/history-replay.ts";
import { withDshRevert } from "../server/dsh-revert.ts";

// A fake provider the wrapper sits on: every input is recorded and the test
// drives the event stream by hand, the way the ACP adapter would.

type Listener = (event: ProviderEvent) => void;

function fakeProvider() {
  const state = {
    listener: undefined as Listener | undefined,
    inputs: [] as ProviderInput[],
  };
  const base: ProviderRegistration = {
    id: "mock",
    label: "mock",
    async connect() {
      const connection: ProviderConnection = {
        version: 1,
        capabilities: ["prompt.message", "prompt.command", "session.persistence"],
        onEvent(listener) {
          state.listener = listener;
          return () => {
            state.listener = undefined;
          };
        },
        async send(input) {
          state.inputs.push(input);
        },
        async close() {},
      };
      return connection;
    },
  };
  const emit = (event: ProviderEvent): void => state.listener?.(event);
  return { base, emit, inputs: state.inputs };
}

function fakeTarget() {
  const calls: string[] = [];
  const target: DshRevertTarget = {
    async withdraw(messageId) {
      calls.push(`withdraw ${messageId}`);
      return { cut: 2, summary: `message ${messageId}` };
    },
    async locate(messageId) {
      calls.push(`locate ${messageId}`);
      return 2;
    },
    revertFiles(cut) {
      calls.push(`revertFiles ${cut}`);
      return { undone: ["/tmp/a.txt"], skipped: ["/tmp/b.txt（内容已变化，未回滚）"] };
    },
  };
  return { target, calls };
}

/** Open one Paseo session on dsh session `dshSessionId`, as the ACP adapter reports it. */
function openSession(emit: (event: ProviderEvent) => void, sessionId: string, dshSessionId: string): void {
  emit({
    type: "session.opened",
    sessionId,
    capabilities: ["prompt.message", "session.persistence"],
    restoration: "core",
    persistence: { version: 1, data: { sessionId: dshSessionId } },
    cwd: "/tmp",
  });
  emit({ type: "session.ready", sessionId });
}

const prompt = (sessionId: string, clientMessageId: string, text: string): ProviderInput => ({
  type: "session.prompt",
  sessionId,
  prompt: { clientMessageId, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } },
});

const echo = (sessionId: string, messageId: string, text: string): ProviderEvent => ({
  type: "timeline.item",
  sessionId,
  item: { type: "user_message", id: `dsh:prompt:${messageId}`, messageId, text, revertToken: messageId },
});

async function connect() {
  const targets: DshRevertRegistry = new Map();
  const { target, calls } = fakeTarget();
  targets.set("dsh-1", target);
  const fake = fakeProvider();
  const connection = await withDshRevert(fake.base, targets).connect({ versions: [1], capabilities: [] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  return { connection, events, targets, calls, ...fake };
}

test("Paseo's rewind is offered and reaches the dsh process hosting the session", async (t) => {
  const { connection, events, inputs, emit, calls } = await connect();
  t.after(() => connection.close());
  for (const capability of ["session.revert.conversation", "session.revert.files", "session.revert.both"]) {
    assert.ok(connection.capabilities.includes(capability), `${capability} is negotiated with Paseo`);
  }

  // The input names Paseo's session id; the registry is keyed by dsh's.
  openSession(emit, "agent-1", "dsh-1");
  const opened = events.find((event) => event.type === "session.opened");
  assert.ok(
    opened?.type === "session.opened" && opened.capabilities.includes("session.revert.both"),
    "the opened session advertises the rewind Paseo gates its entry point on",
  );

  await connection.send({ type: "session.revert", requestId: "revert-1", sessionId: "agent-1", token: "u2", scope: "conversation" });
  assert.deepEqual(calls, ["withdraw u2"]);
  assert.deepEqual(events.at(-1), { type: "request.completed", requestId: "revert-1" });
  assert.ok(
    !inputs.some((input) => input.type === "session.revert"),
    "the adapter below has no revert; the wrapper never forwards the input",
  );
});

test("a rewind Paseo cannot place fails with a reason it can show as is", async (t) => {
  const { connection, events, targets, emit } = await connect();
  t.after(() => connection.close());

  await connection.send({ type: "session.revert", requestId: "r-closed", sessionId: "agent-none", token: "u2", scope: "conversation" });
  const closed = events.at(-1);
  assert.equal(closed?.type === "request.failed" ? closed.error.message : "", "dsh 会话当前未连接，无法回退；请重新打开该会话后重试");

  openSession(emit, "agent-1", "dsh-1");
  targets.delete("dsh-1");
  await connection.send({ type: "session.revert", requestId: "r-gone", sessionId: "agent-1", token: "u2", scope: "conversation" });
  const gone = events.at(-1);
  assert.match(gone?.type === "request.failed" ? gone.error.message : "", /未连接/);

  targets.set("dsh-1", {
    withdraw: async () => {
      throw new Error("当前会话内容不支持在此处回退（例如包含 bash、后台任务或未完成的调用）");
    },
    locate: async () => 2,
    revertFiles: () => ({ undone: [], skipped: [] }),
  });
  await connection.send({ type: "session.revert", requestId: "r-refused", sessionId: "agent-1", token: "u2", scope: "conversation" });
  const refused = events.at(-1);
  assert.equal(refused?.type, "request.failed", "a refused rewind fails the request");
  assert.match(refused?.type === "request.failed" ? refused.error.message : "", /不支持在此处回退/);

  await connection.send({ type: "session.revert", requestId: "r-token", sessionId: "agent-1", token: { v: 1 }, scope: "conversation" });
  const invalid = events.at(-1);
  assert.match(invalid?.type === "request.failed" ? invalid.error.message : "", /找不到要回退的消息/);
});

test("rewinding only files locates the message and reports the restored files in the timeline", async (t) => {
  const { connection, events, emit, calls } = await connect();
  t.after(() => connection.close());
  openSession(emit, "agent-1", "dsh-1");
  events.length = 0;

  await connection.send({ type: "session.revert", requestId: "r-files", sessionId: "agent-1", token: "u2", scope: "files" });
  assert.deepEqual(calls, ["locate u2", "revertFiles 2"], "the conversation is left alone");
  assert.deepEqual(events.map((event) => event.type), ["timeline.item", "request.completed"]);
  const notice = events[0]?.type === "timeline.item" ? events[0].item : undefined;
  assert.equal(notice?.type, "notification");
  assert.equal(notice?.type === "notification" ? notice.level : "", "info");
  assert.equal(
    notice?.type === "notification" ? notice.message : "",
    "文件回退：已还原：/tmp/a.txt\n跳过：/tmp/b.txt（内容已变化，未回滚）",
  );
});

test("a combined rewind carries its file result across the replay that replaces the timeline", async (t) => {
  const targets: DshRevertRegistry = new Map();
  const { target, calls } = fakeTarget();
  targets.set("dsh-1", target);
  const fake = fakeProvider();
  // The shipped order: the revert wrapper outside the history replay.
  const connection = await withDshRevert(withDshHistoryReplay(fake.base), targets)
    .connect({ versions: [1], capabilities: [] });
  t.after(() => connection.close());
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));

  openSession(fake.emit, "agent-1", "dsh-1");
  events.length = 0;
  await connection.send({ type: "session.revert", requestId: "r-both", sessionId: "agent-1", token: "u2", scope: "both" });
  assert.deepEqual(calls, ["withdraw u2", "revertFiles 2"]);
  assert.deepEqual(events.map((event) => event.type), ["request.completed"], "nothing renders before Paseo replays");

  // Paseo closes the binding and opens a new Paseo session on the same dsh
  // session with history replay; the replayed rows go out first.
  fake.emit({ type: "timeline.item", sessionId: "agent-2", item: { type: "user_message", id: "u1", messageId: "u1", text: "Hello" } });
  openSession(fake.emit, "agent-2", "dsh-1");
  assert.deepEqual(
    events.slice(1).map((event) => event.type),
    ["timeline.item", "session.opened", "timeline.item", "session.ready"],
  );
  const notice = events[3]?.type === "timeline.item" ? events[3].item : undefined;
  assert.equal(
    notice?.type === "notification" ? notice.message : "",
    "文件回退：已还原：/tmp/a.txt\n跳过：/tmp/b.txt（内容已变化，未回滚）",
    "the file result follows the replayed rows and precedes session.ready",
  );

  // Shown once: a later reopen of the same dsh session carries no stale notice.
  events.length = 0;
  openSession(fake.emit, "agent-3", "dsh-1");
  assert.deepEqual(events.map((event) => event.type), ["session.opened", "session.ready"]);
});

test("dsh's echo of a prompt folds into the row Paseo recorded for it", async (t) => {
  const { connection, events, emit } = await connect();
  t.after(() => connection.close());
  openSession(emit, "agent-1", "dsh-1");
  events.length = 0;

  await connection.send(prompt("agent-1", "m-1", "Fix it"));
  emit(echo("agent-1", "user-11", "Fix it"));
  assert.deepEqual(events, [{
    type: "timeline.item",
    sessionId: "agent-1",
    item: {
      type: "user_message",
      id: "user-11",
      messageId: "user-11",
      clientMessageId: "m-1",
      text: "Fix it",
      // Paseo turns this into the row's revert token and provider message id.
      revertToken: "user-11",
    },
  }]);

  // Paseo never sees the echo itself: it would render as a second copy.
  emit(echo("agent-1", "user-12", "prompt from elsewhere"));
  assert.equal(events.length, 1, "an echo with no submitted prompt to fold into is dropped");

  // dsh drops empty text parts and may space the rest differently.
  events.length = 0;
  await connection.send(prompt("agent-1", "m-2", "first\n\nsecond"));
  emit(echo("agent-1", "user-13", "first\nsecond"));
  const folded = events[0]?.type === "timeline.item" ? events[0].item : undefined;
  assert.equal(folded?.type === "user_message" ? folded.clientMessageId : "", "m-2");
  assert.equal(folded?.type === "user_message" ? folded.text : "", "first\n\nsecond", "the row keeps the text Paseo submitted");

  // The same prompt twice in a row matches in submission order.
  events.length = 0;
  await connection.send(prompt("agent-1", "m-3", "again"));
  await connection.send(prompt("agent-1", "m-4", "again"));
  emit(echo("agent-1", "user-14", "again"));
  emit(echo("agent-1", "user-15", "again"));
  assert.deepEqual(
    events.map((event) => event.type === "timeline.item" && event.item.type === "user_message" ? event.item.clientMessageId : undefined),
    ["m-3", "m-4"],
  );
});

test("only message prompts wait for an echo, and only until their turn fails", async (t) => {
  const { connection, events, emit } = await connect();
  t.after(() => connection.close());
  openSession(emit, "agent-1", "dsh-1");
  events.length = 0;

  // A slash command is a prompt too, but dsh records no rewindable message for it.
  await connection.send({
    type: "session.prompt",
    sessionId: "agent-1",
    prompt: { clientMessageId: "cmd-1", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
  });
  emit(echo("agent-1", "user-21", "/compact"));
  assert.deepEqual(events, [], "a command prompt claims no echo");

  await connection.send(prompt("agent-1", "m-1", "never admitted"));
  emit({
    type: "session.prompt_result",
    sessionId: "agent-1",
    clientMessageId: "m-1",
    result: { type: "failed", error: { message: "session closed" } },
  });
  events.length = 0;
  emit(echo("agent-1", "user-22", "never admitted"));
  assert.deepEqual(events, [], "a prompt that failed is no longer waiting");
});
