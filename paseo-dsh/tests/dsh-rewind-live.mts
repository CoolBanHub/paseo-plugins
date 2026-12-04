// Live acceptance script (not part of `npm test`): drives one real dsh
// session through the provider the plugin registers, the way Paseo's own
// runtime does, and exercises Paseo's native session.revert end to end:
// a live prompt's echo makes it rewindable, a withdrawn message leaves the
// model's context, file-only and combined reverts restore checkpointed
// writes, and the session keeps working afterwards.
//
//   node --experimental-strip-types tests/dsh-rewind-live.mts
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_PROTOCOL_VERSION,
  type ProviderEvent,
  type ProviderPersistence,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { createDshProvider } from "../server/provider.ts";
import { dshSessionLogPath } from "../server/probe-cleanup.ts";

const workdir = mkdtempSync(join(tmpdir(), "dsh-rewind-live-"));
const paseoHome = mkdtempSync(join(tmpdir(), "paseo-dsh-rewind-live-"));
process.env.PASEO_HOME = paseoHome;
const dshHome = process.env.DSH_HOME ?? join(homedir(), ".dsh");

const log = (message: string, detail?: unknown) =>
  console.log("[live]", message, detail === undefined ? "" : JSON.stringify(detail).slice(0, 400));
const started = Date.now();
const exited: string[] = [];
const closed: string[] = [];
const provider = createDshProvider((message) => {
  if (message === "dsh acp exited") exited.push(`${Date.now() - started}ms`);
});

type Session = { paseoId: string; dshId: string; persistence: ProviderPersistence };
/** dsh sessions this run created; they are test artifacts and get removed at the end. */
const createdDshSessions = new Set<string>();

const connection = await provider.connect({
  versions: [PROVIDER_PROTOCOL_VERSION],
  capabilities: PROVIDER_CAPABILITIES,
  clientInfo: { name: "rewind-live", version: "1" },
});
const events: ProviderEvent[] = [];
connection.onEvent((event) => {
  events.push(event);
  // Stand in for Paseo's permission prompt: allow every tool call.
  if (event.type === "session.permission") {
    void connection.send({
      type: "session.permission",
      sessionId: event.sessionId,
      permissionId: event.request.id,
      response: { behavior: "allow" },
    });
  }
});

async function waitFor<T>(read: () => T | undefined | null, what: string, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined && value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const timeline = (paseoId: string): ProviderTimelineItem[] =>
  events.filter((event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
    event.type === "timeline.item" && event.sessionId === paseoId)
    .map((event) => event.item);
const describe = (item: ProviderTimelineItem): string => {
  switch (item.type) {
    case "user_message": return `user(${item.messageId ?? "-"}${item.clientMessageId ? `,cmid=${item.clientMessageId}` : ""}${item.revertToken ? ",token" : ""}): ${item.text.slice(0, 60)}`;
    case "assistant_message": return `assistant: ${item.text.slice(0, 60)}`;
    case "notification": return `notice: ${item.message.slice(0, 100)}`;
    case "tool_call": return `tool(${item.status}): ${item.name}`;
    default: return `<${item.type}>`;
  }
};
const show = (label: string, paseoId: string): void => {
  log(label);
  for (const item of timeline(paseoId)) console.log("    ", describe(item));
};

let openCount = 0;
/** Open a Paseo session on dsh session `persistence`, the way Paseo's runtime does. */
async function open(persistence?: ProviderPersistence): Promise<Session> {
  const paseoId = `agent-live-${++openCount}`;
  await connection.send({
    type: "session.open",
    requestId: `open-${paseoId}`,
    sessionId: paseoId,
    ...(persistence ? { persistence } : {}),
    history: persistence ? "replay" : "skip",
    config: { cwd: workdir, env: {}, mcpServers: {}, settings: {}, persist: true, mode: "standard" },
  });
  await waitFor(() => events.find((event) => event.type === "session.ready" && event.sessionId === paseoId), `${paseoId} ready`, 180_000);
  const opened = events.find((event) => event.type === "session.opened" && event.sessionId === paseoId);
  if (opened?.type !== "session.opened" || !opened.persistence) throw new Error("no persistence reported");
  const dshId = String((opened.persistence.data as { sessionId: string }).sessionId);
  createdDshSessions.add(dshId);
  return { paseoId, dshId, persistence: opened.persistence };
}

/** Close a Paseo session the way Paseo's runtime does before it reopens one. */
async function close(paseoId: string): Promise<void> {
  const before = Date.now();
  await connection.send({ type: "session.close", requestId: `close-${paseoId}`, sessionId: paseoId });
  closed.push(`${paseoId}@${before - started}ms (send took ${Date.now() - before}ms)`);
}

/** Send one prompt, wait for its turn and for dsh's echo of the message. */
async function prompt(session: Session, text: string): Promise<string> {
  const clientMessageId = `m-${++openCount}`;
  await connection.send({
    type: "session.prompt",
    sessionId: session.paseoId,
    prompt: { clientMessageId, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } },
  });
  await waitFor(
    () => events.find((event) => event.type === "session.turn" && event.sessionId === session.paseoId
      && event.turnId === `acp:${clientMessageId}` && (event.state === "completed" || event.state === "failed")),
    `turn ${clientMessageId}`,
  );
  const turn = events.find((event) => event.type === "session.turn" && event.turnId === `acp:${clientMessageId}`);
  if (turn?.type === "session.turn" && turn.state === "failed") throw new Error(`turn ${clientMessageId} failed: ${JSON.stringify(turn.error)}`);
  const echo = await waitFor(
    () => timeline(session.paseoId).find((item) => item.type === "user_message" && item.clientMessageId === clientMessageId && item.messageId),
    `the echo of ${clientMessageId}`,
    30_000,
  );
  return String(echo.type === "user_message" ? echo.messageId : "");
}

async function revert(session: Session, scope: "conversation" | "files" | "both", token: string): Promise<void> {
  const requestId = `revert-${++openCount}`;
  await connection.send({ type: "session.revert", requestId, sessionId: session.paseoId, token, scope });
  const settled = await waitFor(
    () => events.find((event) => (event.type === "request.completed" || event.type === "request.failed") && event.requestId === requestId),
    `revert ${requestId}`,
  );
  if (settled.type === "request.failed") throw new Error(`revert ${scope} failed: ${settled.error.message}`);
  log(`revert ${scope} ok`, { token });
}

/** Paseo's rewind of the conversation: the provider reverts, Paseo reopens with history replay. */
async function rewindConversation(session: Session, token: string, scope: "conversation" | "both" = "conversation"): Promise<Session> {
  await revert(session, scope, token);
  await close(session.paseoId);
  return open(session.persistence);
}

try {
  // A cheap model keeps the run short.
  await connection.send({ type: "catalog", requestId: "catalog", cwd: workdir });
  const catalogEvent = await waitFor(
    () => events.find((event) => (event.type === "catalog" && event.requestId === "catalog") || (event.type === "request.failed" && event.requestId === "catalog")),
    "catalog",
  );
  if (catalogEvent.type !== "catalog") throw new Error(`catalog failed: ${JSON.stringify(catalogEvent)}`);
  const flash = catalogEvent.catalog.models.find((model) => model.id.includes("flash")) ?? catalogEvent.catalog.models[0];
  log("model", { id: flash?.id });

  let session = await open();
  if (flash) {
    await connection.send({ type: "session.configure", requestId: "model", sessionId: session.paseoId, changes: { model: flash.id } });
  }
  log("session", { dshId: session.dshId });

  const one = await prompt(session, "Reply with exactly the word ONE and nothing else.");
  const two = await prompt(session, "Reply with exactly the word TWO and nothing else.");
  const target = join(workdir, "note.txt");
  const three = await prompt(session, `Use the write tool exactly once to create the file ${target} containing the single line v3. Do not use bash. Reply with exactly: WROTE`);
  const four = await prompt(session, "Reply with exactly the word FOUR and nothing else.");
  show("after four prompts", session.paseoId);
  if (!existsSync(target)) throw new Error("the write tool did not create note.txt");
  if (readFileSync(target, "utf8").trim() !== "v3") throw new Error(`note.txt has unexpected content: ${readFileSync(target, "utf8")}`);

  // Files only: the conversation stays, the write that answered message 3 is undone.
  await revert(session, "files", three);
  await waitFor(() => timeline(session.paseoId).some((item) => item.type === "notification" && item.message.startsWith("文件回退：")), "the file result");
  log("after files-only revert", { noteExists: existsSync(target) });
  if (existsSync(target)) throw new Error("files-only revert left note.txt in place");
  show("after files-only revert", session.paseoId);

  // Withdraw message 2 with everything after it, then ask what the model remembers.
  session = await rewindConversation(session, two);
  show("replayed after withdrawing message 2", session.paseoId);
  const replayed = timeline(session.paseoId).filter((item) => item.type === "user_message");
  if (replayed.some((item) => item.type === "user_message" && /^(Reply with exactly the word TWO|Use the write tool|Reply with exactly the word FOUR)/.test(item.text))) {
    throw new Error("withdrawn messages still render after replay");
  }
  if (!replayed.some((item) => item.type === "user_message" && item.revertToken === one)) {
    throw new Error("the kept first message lost its revert token");
  }
  const probe = await prompt(session, "Which single word did I ask you to reply with before this message? Answer with that word only.");
  show("after the memory probe", session.paseoId);
  const probeReply = timeline(session.paseoId).filter((item) => item.type === "assistant_message").at(-1)?.text ?? "";
  log("model remembers", { probeReply: probeReply.slice(0, 80) });
  if (!/ONE/i.test(probeReply) || /TWO|FOUR|WROTE/i.test(probeReply)) {
    throw new Error(`the withdrawn messages are still in the model's context: ${probeReply}`);
  }

  // The slash command's keep-and-trim, across the marker the withdrawal left:
  // it keeps message 1 and its reply, and everything after message 1 goes.
  events.length = 0;
  await connection.send({
    type: "session.prompt",
    sessionId: session.paseoId,
    prompt: { clientMessageId: "cmd-rewind", delivery: "auto", input: { type: "command", name: "rewind", arguments: "2" } },
  });
  await waitFor(
    () => events.find((event) => event.type === "session.notice" && event.notice.title === "会话已回退"),
    "the /rewind notice",
  );
  // The slash path ends its own connection about 1.5s after the rewind.
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  session = await open(session.persistence);
  show("replayed after /rewind 2", session.paseoId);
  const kept = timeline(session.paseoId).filter((item) => item.type === "user_message");
  if (kept.some((item) => item.type === "user_message" && /Which single word/.test(item.text))) {
    throw new Error("/rewind 2 kept the probe it should have trimmed");
  }
  const afterSlash = await prompt(session, "Which single word did I ask you to reply with before this message? Answer with that word only.");
  void afterSlash;
  const afterSlashReply = timeline(session.paseoId).filter((item) => item.type === "assistant_message").at(-1)?.text ?? "";
  log("model remembers after /rewind 2", { afterSlashReply: afterSlashReply.slice(0, 80) });
  if (!/ONE/i.test(afterSlashReply) || /TWO|FOUR|WROTE/i.test(afterSlashReply)) {
    throw new Error(`/rewind 2 across a marker left trimmed content in the model's context: ${afterSlashReply}`);
  }

  // A combined rewind of the whole conversation, first message included.
  session = await rewindConversation(session, one, "both");
  show("replayed after withdrawing the first message", session.paseoId);
  const remaining = timeline(session.paseoId).filter((item) => item.type === "user_message");
  if (remaining.some((item) => item.type === "user_message" && item.revertToken !== undefined)) {
    throw new Error("withdrawing the first message left an earlier one behind");
  }
  const again = await prompt(session, "List every word I asked you to reply with earlier in this conversation. If there was none, answer NONE.");
  const againReply = timeline(session.paseoId).filter((item) => item.type === "assistant_message").at(-1)?.text ?? "";
  log("model remembers after full withdrawal", { againReply: againReply.slice(0, 80) });
  // NONE holds no "ONE" of its own: match whole words only.
  if (/\b(ONE|TWO|FOUR|WROTE)\b/i.test(againReply)) {
    throw new Error(`the first message is still in the model's context: ${againReply}`);
  }

  // The session survives a fresh process: close, reopen and keep talking.
  await close(session.paseoId);
  session = await open(session.persistence);
  show("reopened in a fresh process", session.paseoId);
  const last = await prompt(session, "Reply with exactly the word ALIVE and nothing else.");
  const lastReply = timeline(session.paseoId).filter((item) => item.type === "assistant_message").at(-1)?.text ?? "";
  if (!/ALIVE/i.test(lastReply)) throw new Error(`the session no longer answers after the rewinds: ${lastReply}`);
  await close(session.paseoId);
  await new Promise((resolve) => setTimeout(resolve, 6_500));
  log("closes", closed);
  log("dsh acp exits (ms since start)", exited);

  console.log("LIVE REWIND ACCEPTANCE: PASS");
} catch (error) {
  console.error("LIVE REWIND ACCEPTANCE: FAIL", error);
  process.exitCode = 1;
} finally {
  await connection.close().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  log("closes", closed);
  log("dsh acp exits (ms since start)", exited);
  // The run's own dsh sessions are test artifacts: remove them from dsh's list.
  for (const dshId of createdDshSessions) {
    const logPath = dshSessionLogPath(dshId, { home: dshHome });
    if (logPath) rmSync(dirname(logPath), { recursive: true, force: true });
    rmSync(join(dshHome, "storages", "session_projcache", "sessions", `${dshId}.json`), { force: true });
    log("removed live test session", { dshId, hadLog: Boolean(logPath) });
  }
  rmSync(workdir, { recursive: true, force: true });
  rmSync(paseoHome, { recursive: true, force: true });
}
