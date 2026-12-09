// Live acceptance script (not part of `npm test`): drives one real dsh
// session through the provider this plugin registers and checks that the
// Agent Teams toggle is saved by dsh, that a Team session gets the shared
// task tools, and that the selection and the task board survive a reopen.
// It spends a few short turns on the acp profile's model route.
//
//   node --experimental-strip-types tests/dsh-team-live.mts
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_PROTOCOL_VERSION,
  ProviderEventSchema,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderPersistence,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { createDshProvider } from "../server/provider.ts";
import { dshHomePath, dshSessionLogPath, readDshSessionEventsTail } from "../server/probe-cleanup.ts";
import { TEAM_SETTING_ID } from "../server/dsh-labels.ts";

const workdir = mkdtempSync(join(tmpdir(), "dsh-team-live-"));
const paseoHome = mkdtempSync(join(tmpdir(), "paseo-dsh-team-live-"));
process.env.PASEO_HOME = paseoHome;
process.env.DSH_HOME = process.env.DSH_HOME ?? join(homedir(), ".dsh");

const log = (message: string, detail?: unknown) =>
  console.log("[live]", message, detail === undefined ? "" : JSON.stringify(detail).slice(0, 600));

// The provider exactly as index.server.ts registers it.
const provider = createDshProvider(log);

// Paseo's rules for a plugin's provider events, as its plugin host applies
// them: a real host rejects a malformed event, so any entry is a blocker.
const violations: string[] = [];
const events: ProviderEvent[] = [];
let connection: ProviderConnection | undefined;

async function until<T>(
  label: string,
  read: () => T | undefined | Promise<T | undefined>,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting for ${label}`);
}

type ConfigEvent = Extract<ProviderEvent, { type: "session.config" }>;
type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type NoticeItem = Extract<ProviderTimelineItem, { type: "notification" }>;

/** The composer setting as Paseo is last shown it; undefined while it is absent. */
const teamToggle = () => {
  const latest = events.filter((event): event is ConfigEvent => event.type === "session.config").at(-1);
  const setting = latest?.config.settings?.find((entry) => entry.id === TEAM_SETTING_ID);
  return setting?.type === "select" ? setting : undefined;
};
const rowsOf = (sessionId: string) => events.flatMap((event) =>
  event.type === "timeline.item" && event.sessionId === sessionId ? [event.item] : []);
/** The text of the task board's stable Team row as it was last rendered. */
const boardText = (sessionId: string) => {
  const board = rowsOf(sessionId)
    .filter((item): item is ToolItem => item.type === "tool_call" && item.name === "Team")
    .at(-1);
  return board?.detail.type === "plain_text" ? board.detail.text ?? "" : "";
};
const teamNoticeRows = (sessionId: string) => rowsOf(sessionId)
  .filter((item): item is NoticeItem => item.type === "notification")
  .map((item) => item.message)
  .filter((message) => message.startsWith("智能体团队"));
const teamNoticeEvents = () => events.flatMap((event) =>
  event.type === "session.notice" && event.notice.title === "智能体团队" ? [event.notice.description ?? ""] : []);
const taskTools = (sessionId: string) => rowsOf(sessionId).flatMap((item) =>
  item.type === "tool_call" && item.name.startsWith("team_task_") ? [`${item.name}:${item.status}`] : []);

let dshSessionId: string | undefined;
let persistence: ProviderPersistence | undefined;
let failure: unknown;
try {
  connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [...PROVIDER_CAPABILITIES] });
  connection.onEvent((event) => {
    if (!ProviderEventSchema.safeParse(event).success) violations.push(`${event.type} failed the provider event schema`);
    events.push(event);
    // The task needs nothing outside its own temporary directory.
    if (event.type === "session.permission") {
      void connection?.send({
        type: "session.permission",
        sessionId: event.sessionId,
        permissionId: event.request.id,
        response: { behavior: "deny", message: "live acceptance: no escalation is needed" },
      });
    }
  });

  const open = (sessionId: string, restore?: ProviderPersistence): Promise<void> => connection!.send({
    type: "session.open",
    requestId: `open-${sessionId}`,
    sessionId,
    persistence: restore,
    history: restore ? "replay" : "skip",
    config: { cwd: workdir, env: {}, mcpServers: {}, settings: {}, persist: true },
  });
  const ready = (sessionId: string) => until(
    "the session to become ready",
    () => events.find((event) => event.type === "session.ready" && event.sessionId === sessionId),
    180_000,
  );
  const setTeam = async (requestId: string, sessionId: string, enabled: boolean) => {
    const before = events.length;
    await connection!.send({
      type: "session.configure",
      requestId,
      sessionId,
      changes: {
        providerOptions: { [TEAM_SETTING_ID]: String(enabled) },
        settings: { [TEAM_SETTING_ID]: String(enabled) },
      },
    });
    return until("the toggle request to settle", () => events.slice(before).find((event) =>
      (event.type === "request.completed" || event.type === "request.failed") && event.requestId === requestId), 60_000);
  };
  // The frame-by-frame reader history replay uses.
  const logEvents = async () => (await readDshSessionEventsTail(dshSessionId!, { home: dshHomePath() })) ?? [];
  const savedModes = async () => (await logEvents()).flatMap((event) =>
    event.type === "team/mode" ? [String(Boolean(event.data?.enabled))] : []);
  const savedTasks = async () => (await logEvents()).flatMap((event) =>
    event.type === "team/task" ? [(event.data?.task as { status?: string } | undefined)?.status ?? "?"] : []);

  await open("root-1");
  await ready("root-1");
  const opened = events.find((event) => event.type === "session.opened" && event.sessionId === "root-1");
  if (opened?.type !== "session.opened") throw new Error("the session was not announced");
  persistence = opened.persistence;
  dshSessionId = (persistence?.data as { sessionId?: string } | undefined)?.sessionId;
  if (!dshSessionId) throw new Error("the session opened without its dsh session id");

  // The bridge reports whether this dsh offers Agent Teams once it has the session.
  const offered = await until("the Agent Teams toggle", () => teamToggle(), 30_000);
  if (offered.value !== "false") throw new Error(`a new session opened with Agent Teams ${offered.value}`);
  log("toggle offered", { dshSessionId, label: offered.label });

  const turnedOn = await setTeam("team-on", "root-1", true);
  if (turnedOn.type !== "request.completed") throw new Error(`turning Agent Teams on failed: ${JSON.stringify(turnedOn)}`);
  if (teamToggle()?.value !== "true") throw new Error("the setting does not show the selection dsh saved");
  await until("the saved selection", async () => ((await savedModes()).join() === "true" ? true : undefined), 15_000);
  const onNotices = teamNoticeEvents();
  log("Agent Teams on", { modes: await savedModes(), notices: onNotices });
  if (!onNotices.some((notice) => notice.includes("已开启"))) throw new Error("turning Agent Teams on was not announced");

  const prompt = "Use team_task_create to create exactly two shared tasks: subject \"alpha\" with description \"task a\", and "
    + "subject \"beta\" with description \"task b\". Then read the first task's revision with team_task_get and claim it with "
    + "team_task_update (action claim). Do not use any other tool and do not start any subagent. Reply with just: DONE.";
  await connection.send({
    type: "session.prompt",
    sessionId: "root-1",
    prompt: { clientMessageId: "prompt-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: prompt }] } },
  });
  await until("the Team turn to end", () => events.find((event) =>
    (event.type === "session.prompt_result" && event.sessionId === "root-1" && event.result.type !== "turn")
    || (event.type === "session.turn" && event.sessionId === "root-1" && event.state !== "started")), 300_000);

  const liveBoard = boardText("root-1");
  const liveTasks = await savedTasks();
  log("live result", { tools: taskTools("root-1"), tasks: liveTasks, board: liveBoard });
  if (taskTools("root-1").filter((name) => name === "team_task_create:completed").length !== 2) {
    throw new Error(`the Team session did not create its two tasks: ${taskTools("root-1").join(", ")}`);
  }
  if (!liveBoard.includes("● task-1 alpha") || !liveBoard.includes("○ task-2 beta")) {
    throw new Error(`the task board does not show the claimed and the pending task: ${liveBoard}`);
  }
  if (liveTasks.join() !== "pending,pending,in_progress") throw new Error(`unexpected task log: ${liveTasks.join()}`);
  if (violations.length) throw new Error(`host violations: ${violations.join("; ")}`);

  // Paseo closes the runtime of an idle agent and opens it again later.
  const beforeClose = events.length;
  await connection.send({ type: "session.close", requestId: "close-1", sessionId: "root-1" });
  await until("the session to close", () => events.slice(beforeClose).find((event) =>
    event.type === "session.closed" && event.sessionId === "root-1"), 60_000);

  const reopened = events.length;
  await open("root-2", persistence);
  await ready("root-2");
  const restored = await until("the reopened session's toggle", () => {
    const toggle = teamToggle();
    return toggle?.value === "true" ? toggle : undefined;
  }, 30_000);
  // Replayed rows follow session.ready; give the replay a moment to land.
  const replayedBoard = await until("the replayed task board", () => {
    const text = boardText("root-2");
    return text.includes("task-1") ? text : undefined;
  }, 30_000);
  log("reopened", { toggle: restored.value, board: replayedBoard, notices: teamNoticeRows("root-2") });
  if (!replayedBoard.includes("● task-1 alpha") || !replayedBoard.includes("○ task-2 beta")) {
    throw new Error(`the replayed task board lost its tasks: ${replayedBoard}`);
  }
  if (!teamNoticeRows("root-2").some((message) => message.includes("已开启"))) {
    throw new Error("the replay does not show the saved selection");
  }
  if (events.slice(reopened).some((event) => event.type === "session.notice" && event.notice.title === "智能体团队")) {
    throw new Error("reopening announced a Team change that did not happen");
  }

  const turnedOff = await setTeam("team-off", "root-2", false);
  if (turnedOff.type !== "request.completed") throw new Error(`turning Agent Teams off failed: ${JSON.stringify(turnedOff)}`);
  if (teamToggle()?.value !== "false") throw new Error("the setting does not show Agent Teams off");
  await until("the saved selection", async () => ((await savedModes()).join() === "true,false" ? true : undefined), 15_000);
  const offTasks = await savedTasks();
  log("Agent Teams off", { modes: await savedModes(), tasksKept: offTasks.length });
  if (offTasks.length !== 3) throw new Error("turning Agent Teams off dropped the task board");
  if (violations.length) throw new Error(`host violations: ${violations.join("; ")}`);

  await connection.close();
  connection = undefined;
  console.log("LIVE TEAM ACCEPTANCE: PASS");
} catch (error) {
  failure = error;
  log("FAILED", { error: error instanceof Error ? error.message : String(error), violations });
  // What dsh had written when the run gave up, for telling a plugin fault
  // from a log that never got the record.
  if (dshSessionId) {
    log("dsh log at failure", {
      log: dshSessionLogPath(dshSessionId, { home: process.env.DSH_HOME! }),
      events: ((await readDshSessionEventsTail(dshSessionId, { home: dshHomePath() })) ?? []).map((event) => event.type),
    });
  }
} finally {
  await connection?.close().catch(() => undefined);
  // The test's own dsh session lives in one bucket keyed by its temporary
  // working directory; nothing else is filed there.
  const logPath = dshSessionId ? dshSessionLogPath(dshSessionId, { home: process.env.DSH_HOME! }) : undefined;
  if (logPath) {
    const bucket = dirname(dirname(logPath));
    if (basename(bucket).includes("dsh-team-live-")) {
      const ids = readdirSync(bucket);
      rmSync(bucket, { recursive: true, force: true });
      const cache = join(process.env.DSH_HOME!, "storages", "session_projcache", "sessions");
      for (const id of ids) {
        for (const name of [`${id}.json`, `session-${id}.json`]) rmSync(join(cache, name), { force: true });
      }
      log("removed the test's dsh session", { bucket: basename(bucket), sessions: ids.length });
    } else {
      log("left the dsh session bucket in place", { bucket });
    }
  }
  rmSync(workdir, { recursive: true, force: true });
  rmSync(paseoHome, { recursive: true, force: true });
}
process.exit(failure === undefined ? 0 : 1);
