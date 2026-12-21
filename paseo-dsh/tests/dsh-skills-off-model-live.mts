// Live acceptance script (not part of `npm test`): opens real dsh sessions
// through the provider this plugin registers on a model the Skills list file
// names under `skillsOffModels`, and checks from dsh's own session log that
// such a session's model requests go without the skill tool and that no skills
// catalog is ever published, even for a skill its directory gains while it
// runs, while the same model opened as Paseo saved it, with Skills on, gets
// both, and the 注入 Skills switch takes both away and gives them back while
// the session runs. The session's Skills list is still read.
// It spends four short turns on that model's route.
//
//   node --experimental-strip-types tests/dsh-skills-off-model-live.mts
//
// DSH_LIVE_SKILLS_OFF_MODEL is the model as Paseo names it, and
// DSH_LIVE_SKILLS_OFF_ENTRY the list entry that names it; both default to the
// local qwen4.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_PROTOCOL_VERSION,
  ProviderEventSchema,
  type ProviderConnection,
  type ProviderEvent,
} from "@getpaseo/plugin/server/provider";
import { createDshProvider } from "../server/provider.ts";
import { DshSkillsService } from "../server/dsh-skills.ts";
import { dshHomePath, dshSessionLogPath, readDshSessionEventsTail } from "../server/probe-cleanup.ts";
import { SKILLS_SETTING_ID } from "../server/dsh-labels.ts";

const model = process.env.DSH_LIVE_SKILLS_OFF_MODEL ?? '["qwen4","qwen4"]';
const entry = process.env.DSH_LIVE_SKILLS_OFF_ENTRY ?? "qwen4";

const workdir = mkdtempSync(join(tmpdir(), "dsh-skills-off-model-live-"));
// The plugin's own data lives in a scratch home: the Skills list this script
// writes is not the one the user's Paseo reads.
const paseoHome = mkdtempSync(join(tmpdir(), "paseo-dsh-skills-off-model-live-"));
process.env.PASEO_HOME = paseoHome;
process.env.DSH_HOME = process.env.DSH_HOME ?? join(homedir(), ".dsh");

const log = (message: string, detail?: unknown) =>
  console.log("[live]", message, detail === undefined ? "" : JSON.stringify(detail).slice(0, 900));

// The list file, as a user edits it: the model's sessions start with Skills off.
const skills = new DshSkillsService();
mkdirSync(dirname(skills.file), { recursive: true });
writeFileSync(skills.file, JSON.stringify({ version: 1, disabled: [], known: {}, skillsOffModels: [entry] }));

// The provider and the Skills list exactly as index.server.ts wires them.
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

/** The composer setting as Paseo is last shown it for a session; undefined while it is absent. */
const skillsToggle = (sessionId: string) => {
  const latest = events.filter((event): event is ConfigEvent => event.type === "session.config" && event.sessionId === sessionId).at(-1);
  const setting = latest?.config.settings?.find((item) => item.id === SKILLS_SETTING_ID);
  return setting?.type === "select" ? setting : undefined;
};

/** What dsh logged of a session's model choices, model requests and skills catalogs, in order. */
interface LogRecords {
  /** Each model dsh selected, as `provider/model`. */
  selections: string[];
  /** The turns that ended. */
  turns: number;
  /** The tool names of each model request; dsh records the list when it first applies and again whenever it changes. */
  requests: string[][];
  /** The skill names of each catalog dsh published into the conversation. */
  catalogs: string[][];
}
const logRecords = async (dshSessionId: string): Promise<LogRecords> => {
  const logged = (await readDshSessionEventsTail(dshSessionId, { home: dshHomePath() })) ?? [];
  const selections = logged.flatMap((event) => {
    if (event.type !== "model/selection") return [];
    const data = event.data as { provider?: unknown; model?: unknown } | undefined;
    return [`${String(data?.provider)}/${String(data?.model)}`];
  });
  const turns = logged.filter((event) => event.type === "turn/end").length;
  const requests = logged.flatMap((event) => {
    if (event.type !== "request/header") return [];
    const header = event.data?.header as { tools?: unknown } | undefined;
    return [[...(Array.isArray(header?.tools) ? header.tools : [])].map((tool) => String((tool as { name?: unknown })?.name))];
  });
  const catalogs = logged.flatMap((event) => {
    if (event.type !== "user/message") return [];
    const source = event.data?.source as { kind?: unknown; entries?: unknown } | undefined;
    if (source?.kind !== "skill-catalog" || !Array.isArray(source.entries)) return [];
    return [source.entries.map((item) => String((item as { name?: unknown })?.name))];
  });
  return { selections, turns, requests, catalogs };
};
const withSkillTool = (tools: string[]) => tools.includes("skill");

let promptSeq = 0;
/** The dsh sessions this script opened, for the log and the cleanup. */
const opened: string[] = [];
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
  const open = async (sessionId: string, savedOn: boolean) => {
    const settings: Record<string, string> = savedOn ? { [SKILLS_SETTING_ID]: "true" } : {};
    await connection!.send({
      type: "session.open",
      requestId: `open-${sessionId}`,
      sessionId,
      history: "skip",
      config: { cwd: workdir, env: {}, mcpServers: {}, settings, persist: true, model },
    });
    await until("the session to become ready", () => events.find((event) => event.type === "session.ready" && event.sessionId === sessionId), 180_000);
    const openedEvent = events.find((event) => event.type === "session.opened" && event.sessionId === sessionId);
    const dshSessionId = (openedEvent?.type === "session.opened" ? openedEvent.persistence?.data as { sessionId?: string } | undefined : undefined)?.sessionId;
    if (!dshSessionId) throw new Error(`${sessionId} opened without its dsh session id`);
    opened.push(dshSessionId);
    return dshSessionId;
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
  };

  // 1. A session on the listed model starts with Skills off: the process
  //    already began it that way, so the first model request goes without the
  //    tool and no catalog is ever published.
  const off = await open("root-off", false);
  const offToggle = await until("the 注入 Skills toggle", () => skillsToggle("root-off"), 30_000);
  check("这个模型的会话打开后「注入 Skills」默认关", offToggle.value === "false", { model, entry, value: offToggle.value });
  const offList = await until("the session's skills", async () => {
    const listed = await skills.list("root-off");
    return listed.live && listed.skills.length > 0 ? listed : undefined;
  }, 30_000);
  check("列表仍然读得到这个会话的 skills，只是不注入", offList.injected === false && offList.supported === true,
    { skills: offList.skills.length, injected: offList.injected });
  await prompt("root-off", "Reply with just the word HELLO. Do not call any tool.");
  const offLog = await until("the session log", async () => {
    const records = await logRecords(off);
    return records.requests.length > 0 ? records : undefined;
  }, 30_000).catch((error: Error) => { log("dsh 日志里没等到模型请求", { error: error.message }); return logRecords(off); });
  log("dsh 日志", { selections: offLog.selections, requests: offLog.requests.map((tools) => tools.length), catalogs: offLog.catalogs.map((names) => names.length) });
  check("dsh 记录：会话用的就是这个模型", offLog.selections.some((selection) => selection.toLowerCase().includes(entry.toLowerCase())), offLog.selections);
  check("dsh 记录：每一步的模型请求都不带 skill 工具", offLog.requests.length > 0 && !offLog.requests.some(withSkillTool),
    { steps: offLog.requests.length, tools: offLog.requests[0]?.length });
  check("dsh 记录：从未发布过 skills 清单", offLog.catalogs.length === 0, { catalogs: offLog.catalogs.map((names) => names.length) });

  // A skill its agent resolves only since, a project skill appearing in its
  // directory, is shadowed before the next step draws a catalog.
  const late = join(workdir, ".agents", "skills", "live-late-skill");
  mkdirSync(late, { recursive: true });
  writeFileSync(join(late, "SKILL.md"), "---\nname: live-late-skill\ndescription: A skill that appeared while the session ran.\n---\n\nDo nothing.\n");
  await prompt("root-off", "Reply with just the word HELLO again. Do not call any tool.");
  const offAgain = await until("the session log", async () => {
    const records = await logRecords(off);
    return records.turns >= 2 ? records : undefined;
  }, 30_000).catch((error: Error) => { log("dsh 日志里没等到第二个回合", { error: error.message }); return logRecords(off); });
  // dsh lists the new skill for the session, so a catalog drawn from the
  // registry would carry it: only the shadow keeps it out.
  const lateResolved = (await skills.list("root-off")).skills.some((skill) => skill.name === "live-late-skill");
  check("dsh 记录：目录里新出现的 skill 已被 dsh 解析，但没进清单，工具也没回来", lateResolved
    && offAgain.catalogs.length === 0 && !offAgain.requests.some(withSkillTool),
  { lateResolved, turns: offAgain.turns, tools: offAgain.requests.map((tools) => tools.length), catalogs: offAgain.catalogs.map((names) => names.length) });

  // 2. What Paseo saved for the agent wins: the same model, saved with Skills
  //    on, opens with the tool and the catalog.
  const on = await open("root-on", true);
  const onToggle = await until("the 注入 Skills toggle", () => skillsToggle("root-on"), 30_000);
  check("同一模型上，Paseo 保存为开的会话打开后仍是开", onToggle.value === "true", { value: onToggle.value });
  await prompt("root-on", "Reply with just the word HELLO. Do not call any tool.");
  const onLog = await until("the session log", async () => {
    const records = await logRecords(on);
    return records.requests.length > 0 && records.catalogs.length > 0 ? records : undefined;
  }, 30_000).catch((error: Error) => { log("dsh 日志里没等到要找的记录", { error: error.message }); return logRecords(on); });
  log("dsh 日志", { selections: onLog.selections, requests: onLog.requests.map((tools) => tools.length), catalogs: onLog.catalogs.map((names) => names.length) });
  check("dsh 记录：保存为开的会话，模型请求带 skill 工具", onLog.requests.length > 0 && onLog.requests.some(withSkillTool),
    { steps: onLog.requests.length, tools: onLog.requests[0]?.length });
  check("dsh 记录：保存为开的会话发布了 skills 清单", onLog.catalogs.length > 0, { catalogs: onLog.catalogs.map((names) => names.length) });

  // 3. The switch while the session runs: off takes the tool away and dsh
  //    publishes an empty catalog in place of the old one; on gives both back.
  const setInject = async (requestId: string, sessionId: string, enabled: boolean) => {
    const before = events.length;
    const options: Record<string, string> = { [SKILLS_SETTING_ID]: String(enabled) };
    await connection!.send({ type: "session.configure", requestId, sessionId, changes: { providerOptions: options, settings: options } });
    await until("the switch request to settle", () => events.slice(before).find((event) =>
      (event.type === "request.completed" || event.type === "request.failed") && event.requestId === requestId), 60_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return events.slice(before);
  };
  const failedRequest = (slice: ProviderEvent[]) => slice.some((event) => event.type === "request.failed");
  const offStart = onLog.requests.length;
  const switchedOff = await setInject("switch-off", "root-on", false);
  check("会话中途关闭注入后回显为关", skillsToggle("root-on")?.value === "false" && !failedRequest(switchedOff), { value: skillsToggle("root-on")?.value });
  await prompt("root-on", "Reply with just the word HELLO. Do not call any tool.");
  const afterOff = await until("the session log", async () => {
    const records = await logRecords(on);
    return records.requests.length >= offStart + 1 && records.catalogs.length >= onLog.catalogs.length + 1 ? records : undefined;
  }, 30_000).catch((error: Error) => { log("dsh 日志里没等到要找的记录", { error: error.message }); return logRecords(on); });
  const sinceOff = afterOff.requests.slice(offStart);
  log("dsh 日志", { requests: afterOff.requests.map((tools) => tools.length), catalogs: afterOff.catalogs.map((names) => names.length) });
  check("dsh 记录：关闭后每一步的模型请求都不带 skill 工具", sinceOff.length > 0 && !sinceOff.some(withSkillTool),
    { steps: sinceOff.length, tools: sinceOff[0]?.length });
  check("dsh 记录：清单被一份空清单替换", (afterOff.catalogs.at(-1)?.length ?? -1) === 0,
    { catalogs: afterOff.catalogs.map((names) => names.length) });

  const onStart = afterOff.requests.length;
  const switchedOn = await setInject("switch-on", "root-on", true);
  check("重新打开后回显为开", skillsToggle("root-on")?.value === "true" && !failedRequest(switchedOn), { value: skillsToggle("root-on")?.value });
  await prompt("root-on", "Reply with just the word HELLO. Do not call any tool.");
  const afterOn = await until("the session log", async () => {
    const records = await logRecords(on);
    return records.requests.length >= onStart + 1 && records.catalogs.length >= afterOff.catalogs.length + 1 ? records : undefined;
  }, 30_000).catch((error: Error) => { log("dsh 日志里没等到要找的记录", { error: error.message }); return logRecords(on); });
  const sinceOn = afterOn.requests.slice(onStart);
  log("dsh 日志", { requests: afterOn.requests.map((tools) => tools.length), catalogs: afterOn.catalogs.map((names) => names.length) });
  check("dsh 记录：重新打开后 skill 工具和清单都回来", sinceOn.some(withSkillTool) && (afterOn.catalogs.at(-1)?.length ?? 0) > 0,
    { steps: sinceOn.length, tools: sinceOn[0]?.length, catalogs: afterOn.catalogs.map((names) => names.length) });

  if (violations.length) throw new Error(`host violations: ${violations.join("; ")}`);
  await connection.close();
  connection = undefined;
  console.log(failed ? "LIVE SKILLS-OFF-MODEL ACCEPTANCE: FAIL" : "LIVE SKILLS-OFF-MODEL ACCEPTANCE: PASS");
} catch (error) {
  failure = error;
  failed = true;
  log("FAILED", { error: error instanceof Error ? error.message : String(error), violations });
} finally {
  await connection?.close().catch(() => undefined);
  // The test's own dsh sessions live in one bucket keyed by its temporary
  // working directory; nothing else is filed there.
  const bucket = opened.length ? dirname(dirname(dshSessionLogPath(opened[0]!, { home: process.env.DSH_HOME! })!)) : undefined;
  if (bucket && basename(bucket).includes("dsh-skills-off-model-live-")) {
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
  rmSync(workdir, { recursive: true, force: true });
  rmSync(paseoHome, { recursive: true, force: true });
}
process.exit(failure === undefined && !failed ? 0 : 1);
