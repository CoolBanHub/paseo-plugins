// Live acceptance script (not part of `npm test`): drives one real dsh
// session through the provider this plugin registers and checks that a skill
// switched off in Paseo leaves the model's skills catalog and can no longer be
// loaded, that the 注入 Skills toggle takes the Skill tool and the catalog away
// and gives them back, that a session saved with the toggle off reopens that
// way, and that a session whose process Paseo closed still lists the skills
// its dsh resolved. What the model was given is read from dsh's own session log: the
// tools of each model request (dsh records the list when it first applies
// and again whenever it changes), and each skills catalog it published. A
// model asked what tools it has answers from its memory of earlier turns,
// which is checked only in a session that never had the tool.
// It spends a few short turns on the acp profile's model route.
//
//   node --experimental-strip-types tests/dsh-skills-live.mts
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
import { DshSkillsService } from "../server/dsh-skills.ts";
import { dshHomePath, dshSessionLogPath, readDshSessionEventsTail } from "../server/probe-cleanup.ts";
import { SKILLS_SETTING_ID } from "../server/dsh-labels.ts";

const workdir = mkdtempSync(join(tmpdir(), "dsh-skills-live-"));
// The plugin's own data lives in a scratch home: the switched-off list this
// script writes is not the one the user's Paseo reads.
const paseoHome = mkdtempSync(join(tmpdir(), "paseo-dsh-skills-live-"));
process.env.PASEO_HOME = paseoHome;
process.env.DSH_HOME = process.env.DSH_HOME ?? join(homedir(), ".dsh");

const log = (message: string, detail?: unknown) =>
  console.log("[live]", message, detail === undefined ? "" : JSON.stringify(detail).slice(0, 900));

// The provider and the Skills list exactly as index.server.ts wires them.
const skills = new DshSkillsService();
const provider = createDshProvider(log, skills);

// Paseo's rules for a plugin's provider events, as its plugin host applies
// them: a real host rejects a malformed event, so any entry is a blocker.
const violations: string[] = [];
const events: ProviderEvent[] = [];
let connection: ProviderConnection | undefined;
let failed = false;
const check = (label: string, ok: boolean, detail?: unknown) => {
  log(`${ok ? "通过" : "失败"}：${label}`, detail);
  if (!ok) failed = true;
};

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

/** The composer setting as Paseo is last shown it for a session; undefined while it is absent. */
const skillsToggle = (sessionId: string) => {
  const latest = events.filter((event): event is ConfigEvent => event.type === "session.config" && event.sessionId === sessionId).at(-1);
  const setting = latest?.config.settings?.find((entry) => entry.id === SKILLS_SETTING_ID);
  return setting?.type === "select" ? setting : undefined;
};
const itemsOf = (slice: ProviderEvent[]) => slice.flatMap((event) => event.type === "timeline.item" ? [event.item] : []);
const replyOf = (slice: ProviderEvent[]) => itemsOf(slice)
  .filter((item) => item.type === "assistant_message")
  .map((item) => (item as { text: string }).text)
  .at(-1) ?? "";
// One line per Skill tool call, as the timeline last showed it: a call is
// announced running, then updated with how it ended.
const skillCalls = (slice: ProviderEvent[]) => {
  const outcomes = new Map<string, string>();
  for (const item of itemsOf(slice)) {
    if (item.type !== "tool_call" || item.name !== "skill") continue;
    outcomes.set(item.callId, `${item.status}${item.status === "failed" ? `：${JSON.stringify(item.error).slice(0, 200)}` : ""}`);
  }
  return [...outcomes.values()];
};
const skillsNotices = (slice: ProviderEvent[]) => slice.flatMap((event) =>
  event.type === "session.notice" && (event.notice.title === "Skills" || event.notice.title === "注入 Skills")
    ? [`${event.notice.title}：${event.notice.description ?? ""}`]
    : []);

/** What dsh logged of its model requests and skills catalogs, in order. */
interface LogRecords {
  /** The tool names of each model request. */
  requests: string[][];
  /** The skill names of each catalog dsh published into the conversation. */
  catalogs: string[][];
}
const logRecords = async (dshSessionId: string): Promise<LogRecords> => {
  const logged = (await readDshSessionEventsTail(dshSessionId, { home: dshHomePath() })) ?? [];
  const requests = logged.flatMap((event) => {
    if (event.type !== "request/header") return [];
    const header = event.data?.header as { tools?: unknown } | undefined;
    return [[...(Array.isArray(header?.tools) ? header.tools : [])].map((tool) => String((tool as { name?: unknown })?.name))];
  });
  const catalogs = logged.flatMap((event) => {
    if (event.type !== "user/message") return [];
    const source = event.data?.source as { kind?: unknown; entries?: unknown } | undefined;
    if (source?.kind !== "skill-catalog" || !Array.isArray(source.entries)) return [];
    return [source.entries.map((entry) => String((entry as { name?: unknown })?.name))];
  });
  return { requests, catalogs };
};
const withSkillTool = (tools: string[]) => tools.includes("skill");
const hasSkillTool = (requests: string[][]) => requests.some(withSkillTool);

let promptSeq = 0;
let dshSessionId: string | undefined;
let persistence: ProviderPersistence | undefined;
let failure: unknown;
try {
  connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [...PROVIDER_CAPABILITIES] });
  connection.onEvent((event) => {
    if (!ProviderEventSchema.safeParse(event).success) violations.push(`${event.type} failed the provider event schema`);
    events.push(event);
    // Nothing here needs anything outside its own temporary directory.
    if (event.type === "session.permission") {
      void connection?.send({
        type: "session.permission",
        sessionId: event.sessionId,
        permissionId: event.request.id,
        response: { behavior: "deny", message: "live acceptance: no escalation is needed" },
      });
    }
  });

  // A select is written and saved as a plain string.
  const saved = (injected: boolean) => ({ [SKILLS_SETTING_ID]: String(injected) });
  const open = (sessionId: string, restore?: ProviderPersistence, settings: Record<string, string> = {}) => connection!.send({
    type: "session.open",
    requestId: `open-${sessionId}`,
    sessionId,
    persistence: restore,
    history: restore ? "replay" : "skip",
    config: { cwd: workdir, env: {}, mcpServers: {}, settings, persist: true },
  });
  const ready = (sessionId: string) => until(
    "the session to become ready",
    () => events.find((event) => event.type === "session.ready" && event.sessionId === sessionId),
    180_000,
  );
  const setInject = async (requestId: string, sessionId: string, enabled: boolean) => {
    const before = events.length;
    await connection!.send({
      type: "session.configure",
      requestId,
      sessionId,
      changes: { providerOptions: saved(enabled), settings: saved(enabled) },
    });
    const settled = await until("the toggle request to settle", () => events.slice(before).find((event) =>
      (event.type === "request.completed" || event.type === "request.failed") && event.requestId === requestId), 60_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return events.slice(before);
  };
  const prompt = async (sessionId: string, text: string) => {
    const before = events.length;
    await connection!.send({
      type: "session.prompt",
      sessionId,
      prompt: { clientMessageId: `prompt-${++promptSeq}`, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } },
    });
    await until("the turn to end", () => events.slice(before).find((event) =>
      (event.type === "session.prompt_result" && event.sessionId === sessionId && event.result.type !== "turn")
      || (event.type === "session.turn" && event.sessionId === sessionId && event.state !== "started")), 300_000);
    // The last rows of a turn follow its end.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return events.slice(before);
  };
  // dsh writes its log in flushes: wait for the records a turn just produced.
  const logged = async (at: { requests: number; catalogs?: number }): Promise<LogRecords> => until("the session log", async () => {
    const records = await logRecords(dshSessionId!);
    return records.requests.length >= at.requests && records.catalogs.length >= (at.catalogs ?? 0) ? records : undefined;
  }, 30_000).catch(async (error: Error) => {
    // What the log has is what the checks below report.
    log("dsh 日志里没等到要找的记录", { want: at, error: error.message });
    return logRecords(dshSessionId!);
  });

  await open("root-1");
  await ready("root-1");
  const opened = events.find((event) => event.type === "session.opened" && event.sessionId === "root-1");
  if (opened?.type !== "session.opened") throw new Error("the session was not announced");
  persistence = opened.persistence;
  dshSessionId = (persistence?.data as { sessionId?: string } | undefined)?.sessionId;
  if (!dshSessionId) throw new Error("the session opened without its dsh session id");

  // 1. The toggle and the list, as the bridge reports them for this session.
  const toggle = await until("the 注入 Skills toggle", () => skillsToggle("root-1"), 30_000);
  check("会话打开后输入框里有「注入 Skills」选项，默认开", toggle.value === "true", { label: toggle.label, choices: toggle.options.map((option) => option.label) });
  const before = await until("the session's skills", async () => {
    const listed = await skills.list("root-1");
    return listed.live && listed.skills.length > 0 ? listed : undefined;
  }, 30_000);
  const bySource: Record<string, number> = {};
  for (const skill of before.skills) bySource[skill.source] = (bySource[skill.source] ?? 0) + 1;
  log("skills 列表", { total: before.skills.length, bySource, injected: before.injected, supported: before.supported });
  check("列表读的是这个会话的 dsh，全部开启", before.injected === true && before.supported === true
    && before.skills.every((skill) => skill.enabled && skill.active));
  const start = await logRecords(dshSessionId);
  check("新会话还没有向模型发过请求，也没有 skills 清单", start.requests.length === 0 && start.catalogs.length === 0, start);

  // A skill to switch off, and one harmless to have the model load.
  const preferred = ["find-skills", "lark-markdown", "paseo-help", "paseo-plugin", "lark-skill-maker"];
  const loadName = preferred.find((name) => before.skills.some((skill) => skill.name === name))
    ?? before.skills.find((skill) => skill.source === "custom")?.name
    ?? before.skills[0]!.name;
  const disabledName = before.skills.find((skill) => skill.source === "user-agents" && skill.name !== loadName)?.name ?? before.skills[0]!.name;
  log("选用的 skills", { switchedOff: disabledName, loaded: loadName });

  // 2. A skill switched off is no longer offered, and can no longer be loaded.
  // The list's own request applies the change inside dsh, so its notice is
  // out before the save answers.
  const beforeNotices = events.length;
  const switched = await skills.save({ sessionId: "root-1", disabled: [disabledName] });
  const switchedRow = switched.skills.find((skill) => skill.name === disabledName);
  check("停用后列表里它不再开启、dsh 也不再向模型提供", switchedRow?.enabled === false && switchedRow.active === false);
  check("其它 skills 不受影响", switched.skills.filter((skill) => skill.name !== disabledName).every((skill) => skill.enabled && skill.active));
  const listNotices = await until("the Skills notice", () => {
    const found = skillsNotices(events.slice(beforeNotices)).filter((notice) => notice.includes(`已停用：${disabledName}`));
    return found.length > 0 ? found : undefined;
  }, 30_000).catch((error: Error) => { log("提示未出现", { error: error.message }); return []; });
  check("时间线出现「Skills 已停用」提示，且只有一条", listNotices.length === 1, listNotices);

  const refusedTurn = await prompt("root-1",
    `Call the \`skill\` tool with name "${disabledName}" exactly once. Do not use any other tool. `
    + "Then reply with just the tool's outcome: OK, or the error text.");
  const refusedCalls = skillCalls(refusedTurn);
  log("模型加载被停用的 skill", { calls: refusedCalls, reply: replyOf(refusedTurn).slice(0, 300) });
  check("模型加载被停用的 skill 失败", refusedCalls.length > 0 && refusedCalls.every((call) => call.startsWith("failed")), refusedCalls);
  const refusedLog = await logged({ requests: 1, catalogs: 1 });
  const offered = refusedLog.catalogs.at(-1) ?? [];
  log("dsh 日志", { requests: refusedLog.requests.map((tools) => tools.length), catalogs: refusedLog.catalogs.map((names) => names.length) });
  check("dsh 记录：skill 工具仍在模型请求里", refusedLog.requests.length > 0 && refusedLog.requests.every(withSkillTool));
  check("dsh 记录：最新一份 skills 清单不再列出它，其它仍在",
    !offered.includes(disabledName) && offered.length === before.skills.length - 1, { offered: offered.length });

  // 3. The toggle off: no Skill tool, and no catalog, from the next model step.
  const offStart = (await logRecords(dshSessionId)).requests.length;
  const off = await setInject("skills-off", "root-1", false);
  check("开关关闭后回显为关", skillsToggle("root-1")?.value === "false" && !off.some((event) => event.type === "request.failed"), skillsNotices(off));
  check("列表说明这个会话不注入", (await skills.list("root-1")).injected === false);
  const offTurn = await prompt("root-1",
    `Call the tool named \`skill\` with name "${loadName}" once. Do not use any other tool. `
    + "Then reply with just the outcome: OK, or the error text. If you have no such tool, reply with just: NO TOOL.");
  const offCalls = skillCalls(offTurn);
  log("关闭后模型尝试加载 skill", { calls: offCalls, reply: replyOf(offTurn).slice(0, 300) });
  check("关闭后 skill 加载不了", !offCalls.some((call) => call.startsWith("completed"))
    && !/^(OK|DONE)\.?$/.test(replyOf(offTurn).trim()), offCalls);
  const offLog = await logged({ requests: offStart + 1, catalogs: 2 });
  const offSince = offLog.requests.slice(offStart);
  log("dsh 日志", { requests: offLog.requests.map((tools) => tools.length), catalogs: offLog.catalogs.map((names) => names.length) });
  check("dsh 记录：关闭后每一步的模型请求都不带 skill 工具", offSince.length > 0 && !hasSkillTool(offSince),
    { steps: offSince.length, tools: offSince[0]?.length });
  check("dsh 记录：清单被一份空清单替换", offLog.catalogs.length >= 2 && offLog.catalogs.at(-1)?.length === 0,
    { catalogs: offLog.catalogs.map((names) => names.length) });

  // 4. The toggle back on: the tool and the catalog return.
  const onStart = (await logRecords(dshSessionId)).requests.length;
  const on = await setInject("skills-on", "root-1", true);
  check("开关重新打开后回显为开", skillsToggle("root-1")?.value === "true" && !on.some((event) => event.type === "request.failed"));
  const loadedTurn = await prompt("root-1",
    `Call the \`skill\` tool with name "${loadName}" exactly once, then stop: do not follow the skill's instructions and do not `
    + "use any other tool. Reply with just: DONE.");
  const loadedCalls = skillCalls(loadedTurn);
  log("重新打开后模型加载 skill", { calls: loadedCalls, reply: replyOf(loadedTurn).slice(0, 300) });
  check("重新打开后模型能加载未被停用的 skill", loadedCalls.some((call) => call.startsWith("completed")), loadedCalls);
  const onLog = await logged({ requests: onStart + 1, catalogs: 3 });
  const restoredCatalog = onLog.catalogs.at(-1) ?? [];
  log("dsh 日志", { requests: onLog.requests.map((tools) => tools.length), catalogs: onLog.catalogs.map((names) => names.length) });
  check("dsh 记录：skill 工具和清单都回来，清单仍不含被停用的",
    hasSkillTool(onLog.requests.slice(onStart)) && restoredCatalog.length === before.skills.length - 1 && !restoredCatalog.includes(disabledName),
    { catalog: restoredCatalog.length });

  // 4b. Switching the skill back on offers it again.
  const beforeRestore = events.length;
  const restoredList = await skills.save({ sessionId: "root-1", disabled: [] });
  const restoredRow = restoredList.skills.find((skill) => skill.name === disabledName);
  check("重新开启后列表里它重新开启、dsh 也重新向模型提供", restoredRow?.enabled === true && restoredRow.active === true);
  const restoreNotices = await until("the Skills notice", () => {
    const found = skillsNotices(events.slice(beforeRestore)).filter((notice) => notice.includes("已全部恢复"));
    return found.length > 0 ? found : undefined;
  }, 30_000).catch((error: Error) => { log("提示未出现", { error: error.message }); return []; });
  check("时间线出现「Skills 已全部恢复」提示，且只有一条", restoreNotices.length === 1, restoreNotices);
  const backStart = (await logRecords(dshSessionId)).requests.length;
  const backTurn = await prompt("root-1",
    `Call the \`skill\` tool with name "${disabledName}" exactly once, then stop: do not follow the skill's instructions and do not `
    + "use any other tool. Reply with just: DONE.");
  const backCalls = skillCalls(backTurn);
  log("重新开启后模型加载它", { calls: backCalls, reply: replyOf(backTurn).slice(0, 300) });
  check("重新开启后模型能加载它", backCalls.some((call) => call.startsWith("completed")), backCalls);
  // dsh logs the tool list when it first applies and again whenever it
  // changes, so the skill being back leaves the list as it was: only a new
  // catalog is waited for.
  const backLog = await logged({ requests: backStart, catalogs: onLog.catalogs.length + 1 });
  const backCatalog = backLog.catalogs.at(-1) ?? [];
  check("dsh 记录：清单重新列出它", backCatalog.includes(disabledName) && backCatalog.length === before.skills.length,
    { catalog: backCatalog.length, catalogs: backLog.catalogs.map((names) => names.length) });
  // Step 5 reopens the session with it switched off again.
  await skills.save({ sessionId: "root-1", disabled: [disabledName] });
  if (violations.length) throw new Error(`host violations: ${violations.join("; ")}`);

  // 5. Paseo closes the runtime of an idle agent and opens it again later,
  //    replaying the switch the agent saved: the first request after that
  //    already goes without the Skill tool.
  await setInject("off-before-close", "root-1", false);
  const beforeClose = events.length;
  await connection.send({ type: "session.close", requestId: "close-1", sessionId: "root-1" });
  const closedAt = Date.now();
  await until("the session to close", () => events.slice(beforeClose).find((event) =>
    event.type === "session.closed" && event.sessionId === "root-1"), 60_000);
  // With its process closed, the list is what this session's dsh last resolved,
  // and a skill switched off meanwhile is saved for its next run. The list is
  // asked for the moment the session is closed, while dsh is still exiting.
  const closedList = await skills.list("root-1");
  log("关闭后立刻读列表", { afterClosedMs: Date.now() - closedAt, live: closedList.live });
  const other = closedList.skills.find((skill) => skill.enabled && skill.active && skill.name !== disabledName);
  check("进程关闭后列表读得到：是这个会话上次运行时的 skills", closedList.live === false && closedList.injected === false
    && closedList.supported === true && closedList.skills.length === before.skills.length,
    { live: closedList.live, injected: closedList.injected, skills: closedList.skills.length });
  const savedClosed = other ? await skills.save({ sessionId: "root-1", disabled: [disabledName, other.name] }) : undefined;
  check("关闭期间停用另一个 skill，保存后的列表读得到", other !== undefined && savedClosed?.live === false
    && savedClosed.skills.find((skill) => skill.name === other.name)?.enabled === false,
    { switchedOff: other?.name, live: savedClosed?.live });

  await open("root-2", persistence, saved(false));
  await ready("root-2");
  const reopenedToggle = await until("the reopened session's toggle", () => skillsToggle("root-2"), 30_000);
  const reopenedList = await skills.list("root-2");
  check("以关闭状态保存的会话重新打开后仍是关闭", reopenedToggle.value === "false"
    && reopenedList.live === true && reopenedList.injected === false, { setting: reopenedToggle.value, injected: reopenedList.injected });
  check("重新打开后停用的 skill 仍然停用", reopenedList.skills.find((skill) => skill.name === disabledName)?.enabled === false);
  check("关闭期间停用的那个，重新打开后 dsh 也不再向模型提供", other !== undefined
    && reopenedList.skills.find((skill) => skill.name === other.name)?.enabled === false
    && reopenedList.skills.find((skill) => skill.name === other.name)?.active === false, { switchedOff: other?.name });
  const reopenStart = (await logRecords(dshSessionId)).requests.length;
  await prompt("root-2", "Reply with just the word HELLO. Do not call any tool.");
  const reopenLog = await logged({ requests: reopenStart + 1 });
  const reopenSince = reopenLog.requests.slice(reopenStart);
  check("dsh 记录：重开后第一步的模型请求就不带 skill 工具", reopenSince.length > 0 && !hasSkillTool(reopenSince),
    { steps: reopenSince.length, tools: reopenSince[0]?.length });

  // Not a check, only what a run happened to show: a subagent this model
  // starts in a session that injects no skills. What its dsh was given is in
  // the child's own log.
  await prompt("root-2",
    "Start exactly one subagent with the `subagent` tool that only replies with the word HELLO. Do not give it a model or a "
    + "provider. Wait for it, then reply with just: DONE.");
  const bucket = dirname(dirname(dshSessionLogPath(dshSessionId, { home: dshHomePath() })!));
  const children = readdirSync(bucket).filter((id) => id !== dshSessionId);
  for (const child of children) {
    const childLog = await logRecords(child);
    log("子代理的 dsh 日志", { child, steps: childLog.requests.length, skillTool: hasSkillTool(childLog.requests), catalogs: childLog.catalogs.length });
  }
  log(children.length ? "子代理日志见上一行" : "模型这次没有启动子代理，子代理继承未在本次实跑中覆盖", { children: children.length });

  const restored = await setInject("on-after-reopen", "root-2", true);
  check("重新打开后可以再打开", skillsToggle("root-2")?.value === "true" && !restored.some((event) => event.type === "request.failed"));
  // The catalog the reopened session publishes with Skills back on leaves out both.
  const sinceOn = await logRecords(dshSessionId);
  await prompt("root-2", "Reply with just the word HELLO. Do not call any tool.");
  const onAgainLog = await logged({ requests: sinceOn.requests.length + 1, catalogs: sinceOn.catalogs.length + 1 });
  const onAgainCatalog = onAgainLog.catalogs.at(-1) ?? [];
  check("dsh 记录：重新开启后的清单不含关闭期间停用的 skill", other !== undefined
    && !onAgainCatalog.includes(other.name) && !onAgainCatalog.includes(disabledName),
    { catalog: onAgainCatalog.length, catalogs: onAgainLog.catalogs.map((names) => names.length) });
  if (violations.length) throw new Error(`host violations: ${violations.join("; ")}`);

  // 6. A session started with the switch off never has the Skill tool or a
  //    catalog. Its model never saw either, so here its own word counts too.
  const freshBefore = events.length;
  await open("root-3", undefined, saved(false));
  await ready("root-3");
  const freshOpened = events.slice(freshBefore).find((event) => event.type === "session.opened" && event.sessionId === "root-3");
  const freshSessionId = (freshOpened?.type === "session.opened" ? freshOpened.persistence?.data as { sessionId?: string } | undefined : undefined)?.sessionId;
  check("新会话以关闭状态打开", (await until("the new session's setting", () => skillsToggle("root-3"), 30_000)).value === "false"
    && freshSessionId !== undefined, { setting: skillsToggle("root-3")?.value, dshSession: freshSessionId !== undefined });
  const toolsTurn = await prompt("root-3",
    "List the names of every tool you can call in this turn whose name contains \"skill\" (case-insensitive). "
    + "Reply with a JSON array of names and nothing else.");
  const toolsReply = replyOf(toolsTurn);
  const listedTools = [...toolsReply.matchAll(/"([^"]*skill[^"]*)"/gi)].map((match) => match[1]!);
  log("模型自报带 skill 的工具", { reply: toolsReply.slice(0, 300), listedTools });
  check("模型自报看不到 Skill 工具", !listedTools.some((name) => name.toLowerCase() === "skill"), listedTools);
  if (freshSessionId) {
    const freshLog = await until("the new session's log", async () => {
      const records = await logRecords(freshSessionId);
      return records.requests.length > 0 ? records : undefined;
    }, 30_000);
    check("dsh 记录：这个会话的模型请求不带 skill 工具，也从未发布过 skills 清单",
      !hasSkillTool(freshLog.requests) && freshLog.catalogs.length === 0,
      { requests: freshLog.requests.map((tools) => tools.length), catalogs: freshLog.catalogs.length });
  }
  if (violations.length) throw new Error(`host violations: ${violations.join("; ")}`);

  // 7. As Paseo treats an idle agent: its process closes moments after the
  //    session opened, and nothing was read from it. The Skills list asked for
  //    then still shows what that dsh resolves, without a turn sent.
  const idleBefore = events.length;
  const idleOpenedAt = Date.now();
  await open("root-4");
  await ready("root-4");
  const openMs = Date.now() - idleOpenedAt;
  await connection.send({ type: "session.close", requestId: "close-4", sessionId: "root-4" });
  await until("root-4 to close", () => events.slice(idleBefore).find((event) =>
    event.type === "session.closed" && event.sessionId === "root-4"), 60_000);
  const idleList = await skills.list("root-4");
  check("打开后立刻关闭进程，列表仍读得到这个会话的 skills", idleList.live === false && idleList.injected === true && idleList.supported === true
    && idleList.skills.length === before.skills.length
    && idleList.skills.every((skill) => skill.enabled === (skill.name !== disabledName && skill.name !== other?.name)),
    { openMs, live: idleList.live, injected: idleList.injected, skills: idleList.skills.length });
  // The settings screen asks with no session: what sessions published fills it.
  const anyList = await skills.list();
  check("设置页不带会话的列表也有内容", anyList.live === false && anyList.injected === null
    && anyList.skills.length >= before.skills.length, { skills: anyList.skills.length });
  if (violations.length) throw new Error(`host violations: ${violations.join("; ")}`);

  await connection.close();
  connection = undefined;
  console.log(failed ? "LIVE SKILLS ACCEPTANCE: FAIL" : "LIVE SKILLS ACCEPTANCE: PASS");
} catch (error) {
  failure = error;
  failed = true;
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
  // The test's own dsh sessions live in one bucket keyed by its temporary
  // working directory; nothing else is filed there.
  const logPath = dshSessionId ? dshSessionLogPath(dshSessionId, { home: process.env.DSH_HOME! }) : undefined;
  if (logPath) {
    const bucket = dirname(dirname(logPath));
    if (basename(bucket).includes("dsh-skills-live-")) {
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
process.exit(failure === undefined && !failed ? 0 : 1);
