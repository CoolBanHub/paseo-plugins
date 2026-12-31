import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import type { AcpConnector, AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { DshSessionLaunchContext } from "./session-launch-context";
import { writeFileAtomic } from "./atomic-file.ts";
import { resolveModelOverlay } from "./dsh-catalog.ts";
import { DSH_PTC_CALL_METHOD, DSH_PTC_RESULT_METHOD } from "./ptc-present.ts";
import { DSH_TOOL_CALL_METHOD, DSH_TOOL_RESULT_METHOD } from "./tool-present.ts";
import { imagesInAcpContent, imagesInDshContent, toolSourceFile } from "./tool-images.ts";
import { DSH_EVENT_METHOD } from "./dsh-events.ts";
import { dshSessionLastActivity, dshSessionTitle } from "./dsh-projections.ts";
import { cancelAllDshQuestions, cancelDshQuestion, registerDshQuestion } from "./dsh-questions.ts";
import { SidecarTail, type SidecarTailRecord } from "./sidecar-tail.ts";
import {
  DEFAULT_PERMISSION_OPTIONS,
  DSH_MODES,
  PERMISSION_LABELS,
  PERMISSION_SETTING_DESCRIPTION,
  PERMISSION_SETTING_ID,
  PERMISSION_SETTING_NAME,
  SKILLS_SETTING_CATEGORY,
  SKILLS_SETTING_DESCRIPTION,
  SKILLS_SETTING_ID,
  SKILLS_SETTING_NAME,
  SKILLS_SETTING_OPTIONS,
  TEAM_SETTING_CATEGORY,
  TEAM_SETTING_DESCRIPTION,
  TEAM_SETTING_ID,
  TEAM_SETTING_NAME,
  TEAM_SETTING_OPTIONS,
} from "./dsh-labels.ts";
import type { DshModeId } from "./dsh-labels.ts";
import { foldTeamTask, parseTeamTask, type DshTeamBoard } from "./dsh-team.ts";
import {
  dshSkillsFile,
  sessionSkillViews,
  type DshSkillInfo,
  type DshSkillsService,
  type DshSkillsState,
} from "./dsh-skills.ts";
import {
  loadProtectedSessionIds,
  removeEmptyProbeSession,
  sweepEmptyProbeSessions,
} from "./probe-cleanup.ts";
import { dshFileExists, readDshFile } from "./dsh-files.ts";
import { dshSourceOrder, type DshSource } from "./dsh-cli-order.ts";

/**
 * The bin script of a global `@deepseek-ai/dsh` inside an npm prefix, as npm
 * lays it out: `<prefix>/lib/node_modules/@deepseek-ai/dsh/lib/bin.js`.
 */
const GLOBAL_DSH_SCRIPT = join("lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");

/**
 * npm prefixes that can hold a global `@deepseek-ai/dsh`, most preferred
 * first: the configured one, then every nvm-managed node from the newest down
 * (each version is a prefix of its own), then the system-wide ones. The
 * daemon's PATH usually lacks nvm's bin dir, so a PATH lookup misses a global
 * install that the user's shell runs as `dsh`.
 */
function globalDshPrefixes(): string[] {
  const prefixes: string[] = [];
  const configured = process.env.npm_config_prefix ?? process.env.NPM_CONFIG_PREFIX;
  if (configured) prefixes.push(configured);
  const nvmRoot = join(homedir(), ".nvm", "versions", "node");
  try {
    const versions = readdirSync(nvmRoot)
      .filter((entry) => /^v\d+(?:\.\d+)*$/.test(entry))
      .map((entry) => ({ entry, version: entry.slice(1).split(".").map(Number) }))
      .sort((left, right) => compareVersions(right.version, left.version));
    for (const { entry } of versions) prefixes.push(join(nvmRoot, entry));
  } catch {
    // nvm not installed.
  }
  prefixes.push("/opt/homebrew", "/usr/local");
  return prefixes;
}

/** The DeepSeek Harness desktop app, as macOS names its bundle. */
const DESKTOP_APP = "DeepSeek Harness.app";

/**
 * Where the app keeps the two things the plugin needs from it: the `dsh`
 * command it ships for the terminal, and the dsh package inside its
 * `app.asar`.
 */
const DESKTOP_LAUNCHER = join("Contents", "Resources", "runtime", "cli", "bin", "dsh");
const DESKTOP_RUNTIME = join(
  "Contents",
  "Resources",
  "app.asar",
  "dsh",
  "node_modules",
  "@deepseek-ai",
  "dsh",
  "lib",
  "bin.js",
);

/**
 * The app bundles dsh may come from, most preferred first: the one
 * `DSH_DESKTOP_APP` names, then the user's own Applications folder, then the
 * system-wide one.
 */
function desktopAppBundles(): string[] {
  const configured = process.env.DSH_DESKTOP_APP;
  // An explicit bundle replaces the lookup rather than joining it.
  if (configured) return [configured];
  return [join(homedir(), "Applications", DESKTOP_APP), join("/Applications", DESKTOP_APP)];
}

/** The dsh package `app` carries, when it carries one along with the command that runs it. */
function desktopDshScript(app: string): string | undefined {
  if (!existsSync(join(app, DESKTOP_LAUNCHER))) return undefined;
  const script = join(app, DESKTOP_RUNTIME);
  return dshFileExists(script) ? script : undefined;
}

/**
 * The dsh package of the desktop app a launcher leads to. The `dsh` command
 * the app offers to install is a shell wrapper around the app's own runtime,
 * not a Node script, so wherever one turns up it stands for the app.
 */
function desktopDshScriptOfLauncher(path: string): string | undefined {
  if (!path.endsWith(`/${DESKTOP_LAUNCHER}`)) return undefined;
  return desktopDshScript(path.slice(0, -DESKTOP_LAUNCHER.length - 1));
}

function desktopDsh(): string | undefined {
  for (const app of desktopAppBundles()) {
    const script = desktopDshScript(app);
    if (script) return script;
  }
  return undefined;
}

function globalDsh(): string | undefined {
  for (const prefix of globalDshPrefixes()) {
    const script = join(prefix, GLOBAL_DSH_SCRIPT);
    if (existsSync(script)) return script;
  }
  return undefined;
}

function pathDsh(): string | undefined {
  const pathDirs = (process.env.PATH ?? "").split(":").filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, "dsh");
    if (!existsSync(candidate)) continue;
    try {
      const real = realpathSync(candidate);
      return desktopDshScriptOfLauncher(real) ?? real;
    } catch {
      continue;
    }
  }
  return undefined;
}

function npxDsh(): string | undefined {
  const npxRoot = join(homedir(), ".npm", "_npx");
  try {
    const hits: Array<{ path: string; mtime: number }> = [];
    for (const entry of readdirSync(npxRoot)) {
      const script = join(npxRoot, entry, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
      try {
        const stats = statSync(script);
        if (stats.isFile()) hits.push({ path: script, mtime: stats.mtimeMs });
      } catch {
        // Different package in this cache slot; skip it.
      }
    }
    hits.sort((left, right) => right.mtime - left.mtime);
    return hits[0]?.path;
  } catch {
    return undefined;
  }
}

/** Where the dsh of each source is looked for. */
const DSH_SOURCE_LOOKUPS: Record<DshSource, () => string | undefined> = {
  desktop: desktopDsh,
  global: globalDsh,
  path: pathDsh,
  npx: npxDsh,
};

/**
 * The dsh bin script a source has, when it has one, looked for where
 * `resolveDsh` looks. Nothing is run to find out.
 */
export function dshScriptOfSource(source: DshSource): string | undefined {
  return DSH_SOURCE_LOOKUPS[source]();
}

/** A dsh to run, and the source it was found through. */
export interface ResolvedDsh {
  /** The bin script (`lib/bin.js` of `@deepseek-ai/dsh`). */
  script: string;
  /** The source it came from; `DSH_BIN` for the one that variable names. */
  source: DshSource | "DSH_BIN";
}

/**
 * Locate the dsh bin script (`lib/bin.js` of `@deepseek-ai/dsh`). The
 * daemon's PATH may not include nvm's node, so an install on disk is spawned
 * through an explicit node executable instead of relying on its shebang; the
 * desktop app is spawned through its own launcher instead (see
 * `desktopAppOf`).
 *
 * `DSH_BIN` names the script outright. Otherwise the sources are looked in
 * as the order file lists them (see `dshSourceOrder`), by default: the
 * DeepSeek Harness desktop app, a global `@deepseek-ai/dsh` install, `dsh`
 * on PATH, then the newest copy in the npx cache (left behind by
 * `npx @deepseek-ai/dsh web`).
 */
export function resolveDsh(): ResolvedDsh | undefined {
  const fromEnv = process.env.DSH_BIN;
  if (fromEnv && existsSync(fromEnv)) {
    try {
      const real = realpathSync(fromEnv);
      return { script: desktopDshScriptOfLauncher(real) ?? real, source: "DSH_BIN" };
    } catch {
      return { script: fromEnv, source: "DSH_BIN" };
    }
  }
  for (const source of dshSourceOrder()) {
    const script = DSH_SOURCE_LOOKUPS[source]();
    if (script) return { script, source };
  }
  return undefined;
}

/** The dsh bin script `resolveDsh` finds. */
export function resolveDshScript(): string | undefined {
  return resolveDsh()?.script;
}

/**
 * Locate a real Node executable for spawning dsh. The Paseo daemon runs on
 * Electron, whose binary dsh's launcher rejects by runtime fingerprint, so
 * `process.execPath` is only a last resort.
 *
 * `script` is the bin script `resolveDshScript` picked. One from a global
 * install runs on the node of its own prefix: the two were installed
 * together, and the native addons under dsh are built for that node.
 *
 * Resolution order: DSH_NODE_PATH, the node beside a global install,
 * `node` on PATH, the newest nvm-managed node, Homebrew nodes, then the
 * daemon's own executable.
 */
export function resolveNodePath(script?: string): string {
  const fromEnv = process.env.DSH_NODE_PATH;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  if (script?.endsWith(GLOBAL_DSH_SCRIPT)) {
    const own = join(script.slice(0, -GLOBAL_DSH_SCRIPT.length), "bin", "node");
    if (existsSync(own)) return own;
  }

  const candidates: Array<{ path: string; version: number[] }> = [];
  const addCandidate = (path: string) => {
    const version = versionTupleOf(path);
    if (version) candidates.push({ path, version });
  };
  for (const dir of (process.env.PATH ?? "").split(":").filter(Boolean)) {
    addCandidate(join(dir, "node"));
  }
  const nvmRoot = join(homedir(), ".nvm", "versions", "node");
  try {
    for (const entry of readdirSync(nvmRoot)) addCandidate(join(nvmRoot, entry, "bin", "node"));
  } catch {
    // nvm not installed.
  }
  addCandidate("/opt/homebrew/bin/node");
  addCandidate("/usr/local/bin/node");
  if (candidates.length) {
    candidates.sort((left, right) => compareVersions(right.version, left.version));
    return candidates[0].path;
  }
  return process.execPath;
}

/**
 * The desktop app whose archive holds `script`, when dsh came from one. Its
 * launcher runs dsh on the runtime the app carries: the package sits inside
 * the app's `app.asar`, which only the app's own Electron reads, so no node
 * is picked for it.
 */
export function desktopAppOf(script: string): string | undefined {
  return script.endsWith(`/${DESKTOP_RUNTIME}`) ? script.slice(0, -DESKTOP_RUNTIME.length - 1) : undefined;
}

function versionTupleOf(nodePath: string): number[] | undefined {
  const cached = nodeVersionCache.get(nodePath);
  if (cached) return cached;
  try {
    const output = spawnSync(nodePath, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const match = /^v(\d+(?:\.\d+)*)/.exec((output.stdout ?? "").trim());
    if (!match) return undefined;
    const tuple = match[1].split(".").map((part) => Number.parseInt(part, 10));
    nodeVersionCache.set(nodePath, tuple);
    return tuple;
  } catch {
    return undefined;
  }
}

const nodeVersionCache = new Map<string, number[]>();

const AGENT_PRESET_BRIDGE_SOURCE = `import { appendFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const NL = String.fromCharCode(10);
const PRESETS = new Set(["standard", "ptc", "minimal", "cordis"]);
const SIDECAR_CAP_BYTES = 8 * 1024 * 1024;
const SIDECAR_KEEP_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_MAX_BYTES = 256 * 1024;
// The reveal knobs are env-overridable so tests can exercise the gating
// without waiting real seconds; production uses the defaults below.
const streamKnob = (name, fallback) => {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};
const STREAM_REVEAL_MS = streamKnob("DSH_STREAM_REVEAL_MS", 1500);
const STREAM_INTERVAL_MS = streamKnob("DSH_STREAM_INTERVAL_MS", 500);
const REWIND_PLAIN = new Set(["session/start","session/create","session/end-seed","turn/start","turn/end","step/start","step/end",
  "agent/inbox/spliced","user/message","assistant/message","assistant/attempt","system/message","request/header","request/context","session/title","tool/call","tool/result",
  // Durable-delivery bookkeeping the session log writer appends per flush; it
  // carries no surface or state projection, so rewinding past it is safe.
  "session-log-deepseek/delivery-accepted"]);
const permissionAgents = new Map();
const appliedPermissions = new Map();
const toolCalls = new Map();
// Delegations by child Session id, or by "<creator id> <name>" until dsh
// reports the id: { sessionId, callId, label, announced, bound }.
const subagentRuns = new Map();
// Child Session ids by "<creator id> <name>", from dsh's v3 subagent/catalog.
const subagentNames = new Map();
// subagent/start facts that reached the bridge before their receipt.
const startedChildren = new Map();
const startedRuns = new Set();
const pendingWrites = new Map();
const skillShadows = new Map();
// The shadows there only because their session injects no skills, not
// because the list switches the skill off.
const skillWithheld = new Map();
// The switched-off list each agent's session was last given.
const skillLists = new Map();
const skillDenials = new Map();
const skillsInject = new Map();
const controlFile = process.env.DSH_PERMISSION_CONTROL_FILE;
const catalogFile = process.env.DSH_PERMISSION_CATALOG_FILE;
const ptcEventFile = process.env.DSH_PTC_EVENT_FILE;
const eventFile = process.env.DSH_EVENT_FILE;
const requestDir = process.env.DSH_BRIDGE_REQUEST_DIR;
const responseDir = process.env.DSH_BRIDGE_RESPONSE_DIR;
const commandCatalogFile = process.env.DSH_COMMAND_CATALOG_FILE;
const receiptFile = process.env.DSH_RECEIPT_FILE;
const skillsFile = process.env.DSH_SKILLS_FILE;
// Where each root agent's skills are published for the connector to read with
// the session's open response.
const skillsCatalogFile = process.env.DSH_SKILLS_CATALOG_FILE;
const skillsSnapshots = new Map();

// Whether a new process starts by injecting skills: what Paseo saved for the
// session, so it applies before any request.
function injectsAtStart() {
  return process.env.DSH_SKILLS_INJECT !== "false";
}
let skillsStamp;
let skillsDisabled = new Set();
let appliedSkills;
let skillsSeq = 0;
const skillApplies = new Map();
let questionSeq = 0;
let pollTick = 0;
let processingRequests = false;
let eventSeq = 0;
let ptcSeq = 0;
let receiptSeq = 0;
let rewindSeq = 0;

export const name = "paseo-dsh-agent-preset-bridge";
export const inject = ["agentPresets", "sessionProjections", "permissionPresets", "sessions"];

function cap(value) {
  if (typeof value === "string") return value.length > 20000 ? value.slice(0, 20000) : value;
  if (Array.isArray(value)) return value.map(cap);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map((entry) => [entry[0], cap(entry[1])]));
  }
  return value;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function writeJson(file, value) {
  try {
    writeFileSync(file, JSON.stringify(value));
  } catch {
    // The connector may have torn down its directories on close.
  }
}

// A file another process reads as it changes is replaced whole.
function writeJsonWhole(file, value) {
  if (!file) return;
  try {
    writeFileSync(file + ".tmp", JSON.stringify(value), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  } catch {
    // The connector may have torn down its directories on close.
  }
}

// The connector tails each sidecar by byte offset and dedups re-read records
// by their monotonic record counter, so compaction only drops old lines.
function compactSidecar(file) {
  if (!file) return;
  try {
    if (statSync(file).size <= SIDECAR_CAP_BYTES) return;
    const text = readFileSync(file, "utf8");
    const keep = text.slice(Math.max(0, text.length - SIDECAR_KEEP_BYTES));
    const start = keep.indexOf(NL);
    writeFileSync(file, start === -1 ? "" : keep.slice(start + 1), { mode: 0o600 });
  } catch {
    // Compaction is best-effort; growth alone is not fatal.
  }
}

function appendEvent(kind, sessionId, data) {
  if (!eventFile) return;
  try {
    appendFileSync(eventFile, JSON.stringify({ n: ++eventSeq, kind, sessionId, data: cap(data) }) + NL);
    compactSidecar(eventFile);
  } catch {
    // Event mirroring is best-effort; the agent must keep running.
  }
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join(NL);
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (typeof value.message === "string") return value.message;
  }
  return "";
}

function parseArgs(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

// First token time of one compact assistant stream, mirroring dsh's
// assistantStreamFirstTokenTime: text, reasoning and tool-call deltas count,
// and packed runs reconstruct each member's time from time0/dt. The connector
// uses it together with the committed assistant/message time to derive the
// step's decode duration.
function streamFirstTokenTime(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (const record of stream) {
    if (!record || typeof record !== "object") continue;
    if (record.type === "chunk") {
      const chunk = record.chunk;
      if (!chunk || typeof chunk !== "object") continue;
      const delta = chunk.type === "text-delta" || chunk.type === "reasoning-delta"
        ? typeof chunk.text === "string" && chunk.text !== ""
        : chunk.type === "tool-call-delta"
          && ((typeof chunk.argumentsDelta === "string" && chunk.argumentsDelta !== "") || chunk.name !== undefined);
      if (delta && typeof record.time === "number") return record.time;
      continue;
    }
    const fragments = record.type === "tool-call-chunks"
      ? record.args
      : record.type === "text-chunks" || record.type === "reasoning-chunks"
        ? record.texts
        : undefined;
    if (!Array.isArray(fragments)) continue;
    if (record.type === "tool-call-chunks" && record.name !== undefined && typeof record.time0 === "number") {
      return record.time0;
    }
    const dt = Array.isArray(record.dt) ? record.dt : [];
    let time = record.time0;
    for (let index = 0; index < fragments.length; index += 1) {
      if (index > 0) time += typeof dt[index - 1] === "number" ? dt[index - 1] : 0;
      if (fragments[index] !== "") return typeof time === "number" ? time : undefined;
    }
  }
  return undefined;
}

function selectedPermissions() {
  if (!controlFile) return {};
  const parsed = readJson(controlFile);
  return parsed && typeof parsed === "object" ? parsed : {};
}

async function writeCatalog(ctx) {
  if (!catalogFile) return;
  try {
    const catalog = await ctx.permissionPresets.catalog();
    const sessionPermissions = Object.fromEntries([...permissionAgents].map((entry) => [
      entry[0],
      ctx.permissionPresets.current(entry[1].session),
    ]));
    writeFileSync(catalogFile, JSON.stringify({
      ...catalog,
      options: catalog.options.filter((option) => option.value !== "custom"),
      sessionPermissions,
      agentTeam: teamCatalog(ctx),
    }));
  } catch (error) {
    ctx.logger.warn("paseo-dsh: permission catalog unavailable", error);
  }
}

// dsh's Agent Teams service, when the profile provides one (base-backed
// profiles do). It is read through ctx.get instead of injected so a dsh
// without it still loads this bridge; the connector then offers no toggle.
function teamService(ctx) {
  try {
    return ctx.get("agentTeams");
  } catch {
    return undefined;
  }
}

// Whether dsh offers Agent Teams here, and which root sessions turned it on.
function teamCatalog(ctx) {
  const team = teamService(ctx);
  if (!team || typeof team.isEnabled !== "function") return { available: false };
  const sessions = {};
  for (const [sessionId, agent] of permissionAgents) {
    // A descendant uses its root's selection; only a root's own is a setting.
    if (agent.session.header && agent.session.header.origin === "subagent") continue;
    try {
      if (team.isEnabled(agent) === true) sessions[sessionId] = true;
    } catch (error) {
      ctx.logger.warn("paseo-dsh: team selection unavailable", { sessionId, error });
    }
  }
  return { available: true, sessions };
}

async function applyPermission(ctx, agent, preset) {
  if (typeof preset !== "string" || appliedPermissions.get(agent.session.id) === preset) return;
  try {
    await ctx.permissionPresets.set(agent.session, preset);
    appliedPermissions.set(agent.session.id, preset);
    await writeCatalog(ctx);
  } catch (error) {
    ctx.logger.warn("paseo-dsh: permission preset could not be applied", { preset, error });
  }
}

function writeCommandCatalog(ctx) {
  if (!commandCatalogFile) return;
  const commands = ctx.get("commands");
  if (!commands || typeof commands.list !== "function") return;
  const result = {};
  for (const entry of permissionAgents) {
    try {
      result[entry[0]] = commands.list(entry[1]).map((command) => ({
        name: command.name,
        description: command.description,
        ...(command.input && command.input.hint ? { argumentHint: command.input.hint } : {}),
      }));
    } catch {
      // A closing agent can fail discovery; the next tick retries.
    }
  }
  writeJson(commandCatalogFile, result);
}

function emitSubagentStart(sessionId, callId, childId, provider, label) {
  if (startedRuns.has(childId)) return;
  startedRuns.add(childId);
  appendEvent("subagent-start", sessionId, { callId, childId, provider, label });
}

// Mirror dsh's internal PTC sub-call events into a JSONL sidecar the Paseo
// connector tails (see ptc-present.ts). dsh's own ACP bridge only projects
// the aggregate run_code tool call; the per-tool dispatches recorded here
// are what dsh's clients render as detailed rows.
function ptcMirror(ctx) {
  if (!ptcEventFile) return;
  ctx.on("session/event", (session, event) => {
    if (event.type !== "tool/ptc-dispatch-start" && event.type !== "tool/ptc-dispatch") return;
    try {
      appendFileSync(ptcEventFile, JSON.stringify({
        n: ++ptcSeq,
        kind: event.type === "tool/ptc-dispatch-start" ? "call" : "result",
        sessionId: session.header.id,
        data: cap({
          rootCallId: event.data.rootCallId,
          parentCallId: event.data.parentCallId,
          subCallId: event.data.subCallId,
          name: event.data.name,
          arguments: event.data.arguments,
          isError: event.data.isError,
          content: event.data.content,
        }),
      }) + NL);
      compactSidecar(ptcEventFile);
    } catch (error) {
      ctx.logger.warn("paseo-dsh: ptc event mirror failed", error);
    }
  });
}

// dsh 0.2.2 answers a delegation with "started subagent <name>", a
// model-facing name such as agent-1. The child's Session id is in the v3
// subagent/catalog event written just before that receipt, and in the
// subagent/start fact that fires at activation; whichever is on hand when
// the receipt is mirrored names the child from its first announcement.
// Earlier releases name a child by its Session id, so a name nothing
// catalogues is used as it is.
function rememberSubagentName(sessionId, data) {
  if (!data || typeof data.childId !== "string" || typeof data.name !== "string") return;
  const name = sessionId + " " + data.name;
  subagentNames.set(name, data.childId);
  // A receipt mirrored first filed its delegation under the name: move it, so
  // the lifecycle hooks find it by the Session id they report.
  const run = subagentRuns.get(name);
  if (run && !run.bound) {
    subagentRuns.delete(name);
    run.bound = true;
    subagentRuns.set(data.childId, run);
  }
}

// The subagent/start of a creator whose receipt is not mirrored yet.
function claimStartedChild(sessionId) {
  for (const [childId, fact] of startedChildren) {
    if (fact.parentSessionId !== sessionId) continue;
    startedChildren.delete(childId);
    return childId;
  }
  return undefined;
}

function recordSubagent(sessionId, callId, call, content) {
  if (!call || (call.name !== "subagent" && call.name !== "subagent_fork")) return;
  const output = textOf(content);
  const match = /started subagent ([A-Za-z0-9_-]+)/.exec(output);
  if (!match) return;
  const args = call.arguments && typeof call.arguments === "object" ? call.arguments : {};
  const label = typeof args.description === "string" ? args.description : undefined;
  let childId = subagentNames.get(sessionId + " " + match[1]);
  if (childId !== undefined) startedChildren.delete(childId);
  else childId = claimStartedChild(sessionId);
  subagentRuns.set(childId ?? sessionId + " " + match[1], {
    sessionId,
    callId,
    label,
    announced: childId ?? match[1],
    bound: childId !== undefined,
  });
  emitSubagentStart(
    sessionId,
    callId,
    childId ?? match[1],
    typeof args.type === "string" ? args.type : "subagent",
    label,
  );
}

// The delegation a lifecycle hook reports: by the child Session id it
// carries, or else the one still filed under its name, which that id then
// settles.
function subagentRun(info) {
  if (!info || typeof info.id !== "string") return undefined;
  const known = subagentRuns.get(info.id);
  if (known) return known;
  if (typeof info.parentSessionId !== "string") return undefined;
  for (const [key, run] of subagentRuns) {
    if (run.bound || !key.startsWith(info.parentSessionId + " ")) continue;
    subagentRuns.delete(key);
    run.bound = true;
    subagentRuns.set(info.id, run);
    return run;
  }
  return undefined;
}

// Mirror the events Paseo has no ACP projection for: retries, compaction,
// background jobs, subagents, goals, working-directory changes and plan mode.
// The connector maps them onto timeline rows and notices.
function eventMirror(ctx) {
  if (!eventFile) return;
  ctx.on("session/event", (session, event) => {
    const sessionId = session.header.id;
    const data = event.data || {};
    try {
      if (event.type === "tool/call") {
        toolCalls.set(data.callId, {
          sessionId,
          name: data.name,
          arguments: parseArgs(data.arguments),
        });
        if (toolCalls.size > 1000) {
          const oldest = toolCalls.keys().next().value;
          if (oldest !== undefined) toolCalls.delete(oldest);
        }
        return;
      }
      if (event.type === "tool/ptc-dispatch-start") {
        toolCalls.set(data.subCallId, {
          sessionId,
          name: data.name,
          arguments: data.arguments,
        });
        return;
      }
      if (event.type === "tool/result") {
        const message = data.message || {};
        recordSubagent(sessionId, message.toolCallId, toolCalls.get(message.toolCallId), message.content);
        return;
      }
      if (event.type === "subagent/catalog") {
        rememberSubagentName(sessionId, data);
        return;
      }
      if (event.type === "tool/ptc-dispatch") {
        recordSubagent(sessionId, data.subCallId, toolCalls.get(data.subCallId), data.content);
        return;
      }
      if (event.type === "llm/retry") {
        appendEvent("llm-retry", sessionId, data);
        return;
      }
      if (event.type === "user/message") {
        // A prompt's dsh message id is what a later rewind targets. The
        // provider folds this echo into the row Paseo already recorded for
        // the prompt (see dsh-revert.ts); nothing renders it as its own row.
        if (data.source && data.source.kind === "user" && typeof data.id === "string") {
          appendEvent("prompt-echo", sessionId, {
            messageId: data.id,
            ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
            text: textOf(data.content),
          });
        }
        return;
      }
      if (event.type === "assistant/message") {
        if (data.usage && typeof data.usage === "object") {
          const firstToken = streamFirstTokenTime(data.stream);
          const endTime = typeof event.time === "number" ? event.time : undefined;
          const decodeMs = firstToken !== undefined && endTime !== undefined
            ? Math.max(0, endTime - firstToken)
            : undefined;
          appendEvent("usage", sessionId, {
            turn: data.turn,
            step: data.step,
            usage: data.usage,
            ...(decodeMs !== undefined ? { decodeMs } : {}),
          });
        }
        return;
      }
      if (event.type === "turn/end") {
        appendEvent("turn-end", sessionId, { turn: data.turn, reason: data.reason });
        return;
      }
      if (event.type === "compaction/start") {
        appendEvent("compaction-start", sessionId, data);
        return;
      }
      if (event.type === "compaction/summary") {
        appendEvent("compaction-summary", sessionId, data);
        return;
      }
      if (event.type === "compaction/end") {
        appendEvent("compaction-end", sessionId, data);
        return;
      }
      if (event.type === "job/registered" || event.type === "job/settled") {
        const toolCall = data.toolCall && typeof data.toolCall === "object" ? data.toolCall : undefined;
        const call = toolCall && toolCall.callId ? toolCalls.get(toolCall.callId) : undefined;
        const args = call && call.arguments && typeof call.arguments === "object" ? call.arguments : {};
        const command = call && (call.name === "bash" || call.name === "shell" || call.name === "pwsh")
          ? args.command
          : undefined;
        appendEvent(event.type === "job/registered" ? "job-registered" : "job-settled", sessionId, {
          ...data,
          command: typeof command === "string" ? command : undefined,
        });
        return;
      }
      if (event.type === "goal/change") {
        appendEvent("goal-change", sessionId, data);
        return;
      }
      if (event.type === "working-directory/change") {
        appendEvent("working-directory", sessionId, data);
        return;
      }
      // Agent Teams live in the root session's log: each saved selection
      // and task revision is mirrored as dsh writes it. The connector folds
      // the revisions into the board it shows.
      if (event.type === "team/mode") {
        appendEvent("team-mode", sessionId, {
          enabled: data.enabled === true,
          ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
        });
        return;
      }
      if (event.type === "team/task") {
        appendEvent("team-task", sessionId, { task: data.task });
        return;
      }
      if (event.type === "plan/mode") {
        appendEvent("plan-mode", sessionId, data);
      }
    } catch (error) {
      ctx.logger.warn("paseo-dsh: event mirror failed", { type: event.type, error });
    }
  });

  ctx.on("subagent/start", (info) => {
    const run = subagentRun(info);
    if (!run) {
      // Its receipt is not mirrored yet; recordSubagent claims this fact.
      if (info && typeof info.id === "string" && startedChildren.size < 200) {
        startedChildren.set(info.id, { parentSessionId: info.parentSessionId });
      }
      return;
    }
    emitSubagentStart(run.sessionId, run.callId, info.id, info.provider, run.label);
  });

  ctx.on("subagent/end", (info) => {
    const run = subagentRun(info);
    if (!run) return;
    appendEvent("subagent-end", run.sessionId, {
      callId: run.callId,
      childId: info.id,
      provider: info.provider,
      label: run.label,
      stopReason: info.stopReason,
      output: textOf(info.lastAssistantMessage),
    });
    subagentRuns.delete(info.id);
    startedRuns.delete(run.announced);
    startedRuns.delete(info.id);
    startedChildren.delete(info.id);
  });
}

// Live assistant streaming preview. dsh's ACP bridge only projects the
// settled assistant message, so the first visible token would otherwise wait
// for the whole turn. Frames are transient; accumulate text deltas and mirror
// a throttled preview that the connector renders as one updating row. Quick
// attempts (under STREAM_REVEAL_MS) never surface a row at all.
function streamMirror(ctx) {
  if (!eventFile) return;
  const attempts = new Map();
  ctx.on("agent/assistant-stream", (payload) => {
    const agent = payload && payload.agent;
    const frame = payload && payload.frame;
    if (!agent || !agent.session || !frame || typeof frame.attemptId !== "string") return;
    const sessionId = agent.session.header && agent.session.header.id;
    if (typeof sessionId !== "string") return;
    if (frame.type === "start") {
      attempts.set(frame.attemptId, { lastSent: 0, text: "", chars: 0, started: Date.now(), shown: false });
      return;
    }
    if (frame.type === "chunk") {
      const state = attempts.get(frame.attemptId);
      if (!state) return;
      const chunk = frame.chunk;
      if (chunk && chunk.type === "text-delta" && typeof chunk.text === "string") {
        state.text = (state.text + chunk.text).slice(-2000);
        state.chars += chunk.text.length;
      }
      const now = Date.now();
      if (now - state.started >= STREAM_REVEAL_MS && now - state.lastSent >= STREAM_INTERVAL_MS && state.chars > 0) {
        state.lastSent = now;
        state.shown = true;
        appendEvent("stream-row", sessionId, {
          attemptId: frame.attemptId,
          phase: "running",
          text: state.text,
          chars: state.chars,
        });
      }
      return;
    }
    if (frame.type === "end") {
      const state = attempts.get(frame.attemptId);
      attempts.delete(frame.attemptId);
      if (!state || !state.shown) return;
      const abandoned = !frame.outcome || frame.outcome.kind !== "committed";
      appendEvent("stream-row", sessionId, {
        attemptId: frame.attemptId,
        phase: abandoned ? "failed" : "completed",
        text: state.text,
        chars: state.chars,
      });
    }
  });
}

// Byte-level before-snapshots of the model's write/edit tool calls, appended
// to a sidecar the connector persists per dsh session. bash and other tools
// are deliberately not checkpointed: their file effects cannot be captured
// reliably, and revert fails closed for them instead of guessing.
function fileCheckpoints(ctx) {
  if (!receiptFile) return;
  const snapshotBefore = (callId, path) => {
    try {
      const before = statSync(path);
      if (!before.isFile() || before.size > SNAPSHOT_MAX_BYTES) {
        pendingWrites.set(callId, { path, absent: false, bytes: null });
        return;
      }
      const content = readFileSync(path);
      const after = statSync(path);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        pendingWrites.set(callId, { path, absent: false, bytes: null });
        return;
      }
      pendingWrites.set(callId, { path, absent: false, bytes: content });
    } catch {
      // ENOENT: the file did not exist before this call created it.
      pendingWrites.set(callId, { path, absent: true, bytes: null });
    }
  };
  ctx.on("tools/pre-execute", async (call, next) => {
    try {
      if (call && (call.name === "write" || call.name === "edit")) {
        const args = parseArgs(call.arguments);
        const path = args && typeof args === "object" ? (args.file_path || args.path) : undefined;
        if (typeof path === "string" && path && typeof call.callId === "string") {
          snapshotBefore(call.callId, path);
        }
      }
    } catch {
      // A failed snapshot only means this call is not revertible.
    }
    return next();
  });
  ctx.on("tools/result", (call, result) => {
    try {
      if (!call || typeof call.callId !== "string") return;
      const snapshot = pendingWrites.get(call.callId);
      if (!snapshot) return;
      pendingWrites.delete(call.callId);
      if (!result || result.isError === true) return;
      const agent = call.agent;
      const sessionId = agent && agent.session && agent.session.header ? agent.session.header.id : undefined;
      if (typeof sessionId !== "string" || !sessionId) return;
      let afterDigest;
      try {
        afterDigest = createHash("sha256").update(readFileSync(snapshot.path)).digest("hex");
      } catch {
        afterDigest = undefined;
      }
      let seq;
      try {
        const events = agent.session.snapshotEvents();
        if (Array.isArray(events)) seq = events.length;
      } catch {
        seq = undefined;
      }
      appendFileSync(receiptFile, JSON.stringify({
        n: ++receiptSeq,
        sessionId,
        callId: call.callId,
        tool: call.name,
        path: snapshot.path,
        absentBefore: snapshot.absent === true,
        beforeB64: snapshot.bytes ? snapshot.bytes.toString("base64") : undefined,
        afterDigest,
        seq,
        time: Date.now(),
      }) + NL);
      compactSidecar(receiptFile);
    } catch (error) {
      ctx.logger.warn("paseo-dsh: file receipt failed", error);
    }
  });
}

function isRewindMarker(event) {
  return Boolean(
    event && event.type === "user/message" && typeof event.seq === "number" &&
    event.data && event.data.source && event.data.source.kind === "paseo-rewind" &&
    event.surfaceOp && event.surfaceOp.op === "replace" &&
    typeof event.surfaceOp.startSeq === "number"
  );
}

// Earlier rewind markers. Each one replaced the events from its startSeq up
// to itself, and is a surface node in its own right until a later marker's
// range swallows it.
function rewindMarkers(events) {
  const markers = new Map();
  for (const event of events) {
    if (isRewindMarker(event)) markers.set(event.seq, event.surfaceOp.startSeq);
  }
  const ranges = [...markers].map(([seq, startSeq]) => [startSeq - 1, seq]);
  const isHidden = (seq) => ranges.some((range) => seq > range[0] && seq <= range[1]);
  const isPresentMarker = (event) => {
    if (typeof event !== "object" || !event || !markers.has(event.seq)) return false;
    // Hidden by any range other than the one it created itself.
    return !ranges.some((range) =>
      event.seq > range[0] && event.seq <= range[1] &&
      (range[0] !== markers.get(event.seq) - 1 || range[1] !== event.seq));
  };
  return { isHidden, isPresentMarker };
}

// Resolve the user message a rewind names: a messageId picks it directly, a
// back count counts back from the newest visible one. Messages an earlier
// rewind marker replaced are gone from dsh's context and cannot be targeted.
function locateRewind(events, messageId, back) {
  if (!Array.isArray(events) || events.length === 0 || events.length > 100000) return null;
  const { isHidden, isPresentMarker } = rewindMarkers(events);
  const userMessages = [];
  for (const event of events) {
    if (event.type !== "user/message" || typeof event.seq !== "number" || isHidden(event.seq)) continue;
    const data = event.data || {};
    if (data.source && data.source.kind === "user" && typeof data.id === "string") {
      userMessages.push({ seq: event.seq, id: data.id, text: textOf(data.content) });
    }
  }
  if (userMessages.length === 0) return null;
  if (typeof messageId === "string" && messageId) {
    const target = userMessages.find((entry) => entry.id === messageId) || null;
    return target ? { target, isHidden, isPresentMarker } : null;
  }
  const backIndex = typeof back === "number" && back >= 1 ? Math.floor(back) : 1;
  const target = userMessages[Math.max(0, userMessages.length - backIndex)] || null;
  return target ? { target, isHidden, isPresentMarker } : null;
}

// Conversation rewind appends one marker user message whose native surfaceOp
// replace shadows everything after the chosen cut, using dsh's own log
// semantics. Planning is deliberately conservative: only plain exchanges and
// fully settled read/write/edit calls are rewound; jobs, goals, PTC programs
// and anything stateful fail closed.
function planRewind(events, messageId, back, drop) {
  const located = locateRewind(events, messageId, back);
  if (!located) return null;
  const { target, isHidden, isPresentMarker } = located;
  const summary = target.text && target.text.trim() ? target.text.trim().slice(0, 60) : "更早的消息";
  // A kept target is the cut. A withdrawn one is shadowed along with its
  // reply, so the cut moves to the event before it and the target itself must
  // open the shadowed span.
  const cut = drop ? target.seq - 1 : target.seq;
  const sources = [];
  const openCalls = new Set();
  const toolNames = new Set(["read", "write", "edit"]);
  const declared = new Map();
  for (const event of events) {
    if (typeof event.seq !== "number" || event.seq <= cut) continue;
    // dsh requires a replace to name every surface node it shadows, and an
    // earlier rewind marker inside the span is one of them.
    if (isPresentMarker(event)) {
      sources.push(event.seq);
      continue;
    }
    if (isHidden(event.seq)) continue;
    if (!REWIND_PLAIN.has(event.type)) return null;
    if (event.surfaceOp !== undefined) {
      if (event.surfaceOp !== "append" && event.surfaceOp.op !== "append") return null;
      if (event.surfaceOp === "append" || event.surfaceOp.op === "append") sources.push(event.seq);
    }
    const data = event.data || {};
    if (event.type === "assistant/message") {
      const content = data.message && Array.isArray(data.message.content) ? data.message.content : [];
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" || part.type === "reasoning") continue;
        if (
          part.type !== "tool-call" || typeof part.id !== "string" || !part.id ||
          !toolNames.has(part.name) || typeof part.arguments !== "string" ||
          !Number.isSafeInteger(data.turn) || !Number.isSafeInteger(data.step)
        ) return null;
        declared.set(part.id, { name: part.name, arguments: part.arguments, turn: data.turn, step: data.step });
      }
    } else if (event.type === "tool/call") {
      const spec = declared.get(data.callId);
      if (
        !spec || spec.name !== data.name || spec.arguments !== data.arguments ||
        spec.turn !== data.turn || spec.step !== data.step || !toolNames.has(data.name)
      ) return null;
      openCalls.add(data.callId);
    } else if (event.type === "tool/result") {
      const message = data.message || {};
      if (!openCalls.delete(message.toolCallId)) return null;
    } else if (event.type === "step/end" || event.type === "turn/end") {
      if (openCalls.size) return null;
    }
  }
  if (openCalls.size || sources.length === 0) return null;
  if (drop && sources[0] !== target.seq) return null;
  return { cut, messageId: target.id, summary, first: sources[0], last: sources[sources.length - 1], sources };
}

// Rewinding touches the live session, so the agent must be idle with nothing
// queued: a running turn could still append events or write files.
function assertRewindReady(agent) {
  if (!agent || agent.status !== "idle" || typeof agent.runMaintenance !== "function" || !agent.session) {
    throw new Error("会话忙碌或未就绪，暂时无法回退");
  }
  const inbox = agent.inbox;
  if (
    inbox && ((Array.isArray(inbox.nextTurn) && inbox.nextTurn.length) ||
      (Array.isArray(inbox.nextStep) && inbox.nextStep.length))
  ) {
    throw new Error("会话还有排队中的消息，请等本轮结束后再回退");
  }
}

// A drop request withdraws its target: the message leaves dsh's context
// together with everything after it, which is what Paseo's own rewind does.
async function performRewind(ctx, agent, request) {
  assertRewindReady(agent);
  let plan;
  let appended = false;
  await agent.runMaintenance(async () => {
    const events = agent.session.snapshotEvents();
    if (!Array.isArray(events)) throw new Error("无法读取会话事件");
    plan = planRewind(events, request.messageId, request.back, request.drop === true);
    if (!plan) throw new Error("当前会话内容不支持在此处回退（例如包含 bash、后台任务或未完成的调用）");
    const message = {
      role: "user",
      id: "paseo-rewind-" + Date.now().toString(36) + "-" + (++rewindSeq),
      content: [{ type: "text", text: "Paseo：以上为保留的会话上下文。" }],
      source: { kind: "paseo-rewind" },
    };
    agent.session.append("user/message", message, {
      surfaceOp: { op: "replace", startSeq: plan.first, endSeq: plan.last },
      sourceEventSeqs: plan.sources,
    });
    appended = true;
    if (!ctx.sessions || typeof ctx.sessions.flush !== "function") {
      throw new Error("回退已写入但无法确认持久化");
    }
    const flushed = await ctx.sessions.flush(agent.session);
    if (!flushed) throw new Error("回退已写入但未能确认持久化，请重新打开会话核对");
  });
  return plan;
}

// Where a message's turn starts: the event before it. File receipts carry the
// session length at their tool result, so those after this seq belong to the
// message. Read-only, for reverting files without rewinding the conversation.
async function locateMessage(agent, request) {
  assertRewindReady(agent);
  let cut = null;
  await agent.runMaintenance(async () => {
    const events = agent.session.snapshotEvents();
    const located = locateRewind(Array.isArray(events) ? events : [], request.messageId, undefined);
    if (located) cut = located.target.seq - 1;
  });
  if (cut === null) throw new Error("找不到这条消息，它可能已被回退");
  return cut;
}

// The ACP app has no answerer for ctx.userQuestions. Relay each request to
// Paseo's native question form and return the selected labels / custom text.
function questionBridge(ctx) {
  if (!eventFile || !responseDir) return;
  ctx.on("user-questions/request", async (request, next) => {
    const agent = request.agent;
    if (!agent || !agent.session) return next();
    const requestId = "q-" + Date.now().toString(36) + "-" + (++questionSeq);
    appendEvent("question", agent.session.id, {
      requestId,
      questions: request.questions,
      wait: request.wait,
    });
    const answerFile = join(responseDir, requestId + ".json");
    while (true) {
      const answer = readJson(answerFile);
      if (answer && Array.isArray(answer.answers)) {
        rmSync(answerFile, { force: true });
        return { answers: answer.answers };
      }
      if (request.signal && request.signal.aborted) {
        // dsh gave up waiting (timed ask_user_question): let the connector
        // dismiss the Paseo form so it does not keep waiting for a dead answer.
        appendEvent("question-cancelled", agent.session.id, { requestId });
        throw new Error("user question cancelled");
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
}

// The agent a request names. Paseo can ask about a session whose
// agent/created handling is still running, so give it a moment to appear.
async function liveAgent(sessionId) {
  const deadline = Date.now() + 3000;
  while (!permissionAgents.has(sessionId) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return permissionAgents.get(sessionId);
}

// What the connector needs for the Team toggle: whether dsh offers Agent
// Teams here, the selection this session saved, and its current board. A
// projection that failed to fold is reported instead of hiding the toggle.
async function teamState(ctx, sessionId) {
  const team = teamService(ctx);
  if (!team || typeof team.isEnabled !== "function") return { available: false, enabled: false, tasks: [] };
  const agent = await liveAgent(sessionId);
  if (!agent) return { available: true, enabled: false, tasks: [] };
  let failure;
  const read = (fallback, operation) => {
    try {
      return operation();
    } catch (error) {
      failure = error && error.message ? error.message : String(error);
      return fallback;
    }
  };
  const enabled = read(false, () => team.isEnabled(agent) === true);
  const tasks = read([], () => team.listTasks(agent) ?? []);
  return { available: true, enabled, tasks, ...(failure ? { failure } : {}) };
}

// ---- Skills -------------------------------------------------------------
// dsh offers every skill its registry resolves and has no selection of its
// own on the ACP interface. Paseo keeps one list of switched-off skills in a
// file every bridge reads, and each session has its own 注入 Skills switch.

// The switched-off skills, read again whenever the list file changed.
function disabledSkills() {
  if (!skillsFile) return skillsDisabled;
  let stamp;
  try {
    const stats = statSync(skillsFile);
    stamp = stats.mtimeMs + ":" + stats.size;
  } catch {
    return skillsDisabled;
  }
  if (stamp === skillsStamp) return skillsDisabled;
  skillsStamp = stamp;
  const parsed = readJson(skillsFile);
  skillsDisabled = new Set(parsed && Array.isArray(parsed.disabled) ? parsed.disabled.filter((name) => typeof name === "string") : []);
  return skillsDisabled;
}

function skillRegistry(agent) {
  try {
    return agent.ctx.get("skills");
  } catch {
    return undefined;
  }
}

function disposeQuietly(dispose) {
  try {
    dispose();
  } catch {
    // The agent's scope went away first and took the entry with it.
  }
}

// The switched-off list an agent's session runs with: the one a request
// applied, which the file may not carry yet, or else the file's.
function listOf(agent) {
  return skillLists.get(agent.session.id) ?? disabledSkills();
}

// What an agent's session keeps from the model: the switched-off list, and
// every skill at all while the session injects none.
function applySkills(ctx, agent, disabled) {
  return applyDisabledSkills(ctx, agent, disabled, skillsInject.get(agent.session.id) === false);
}

// One application at a time per agent. Two that overlapped, the one an agent
// gets at creation and a request's with a newer list, would settle in the
// order their skill listings came back: an older list could land after the
// newer one and leave a shadow on a skill that was just switched back on.
function applyDisabledSkills(ctx, agent, disabled, withholdAll = false) {
  const sessionId = agent.session.id;
  skillLists.set(sessionId, disabled);
  const run = (skillApplies.get(sessionId) || Promise.resolve()).catch(() => {}).then(() => shadowSkills(ctx, agent, disabled, withholdAll));
  skillApplies.set(sessionId, run);
  const forget = () => {
    if (skillApplies.get(sessionId) === run) skillApplies.delete(sessionId);
  };
  run.then(forget, forget);
  return run;
}

// A skill switched off keeps its place in dsh's registry and only stops
// being invokable: the agent's own scope layer gets a same-name entry that
// is neither model- nor user-invocable, and dsh's registry lets the nearest
// layer's entry win outright. A session that injects no skills gets the same
// for every skill it resolves: since dsh 0.3.0-rc.4 the catalog listener
// shares the Skill tool's registration scope and reaches an agent whose scope
// restricts the tool, so only a registry layer with nothing invocable keeps
// the catalog away. A shadow is filed under one reason and registered again
// when the other takes over. True when a shadow was added, removed or
// registered again.
async function shadowSkills(ctx, agent, disabled, withholdAll = false) {
  const skills = skillRegistry(agent);
  if (!skills || typeof skills.register !== "function" || typeof skills.list !== "function") return false;
  const sessionId = agent.session.id;
  const mine = skillShadows.get(sessionId) || new Map();
  skillShadows.set(sessionId, mine);
  const withheld = skillWithheld.get(sessionId) || new Set();
  skillWithheld.set(sessionId, withheld);
  const shadow = (entry, off) => {
    mine.set(entry.name, agent.ctx.get("skills").register({
      name: entry.name,
      description: typeof entry.description === "string" ? entry.description : "",
      ...(typeof entry.source === "string" ? { source: entry.source } : {}),
      ...(typeof entry.path === "string" ? { path: entry.path } : {}),
      content: off ? "This skill is switched off in Paseo." : "This session injects no skills in Paseo.",
      invocation: { modelInvocable: false, userInvocable: false },
    }));
    if (off) withheld.delete(entry.name);
    else withheld.add(entry.name);
  };
  let changed = false;
  for (const [name, dispose] of mine) {
    const off = disabled.has(name);
    if (!withholdAll && !off) {
      mine.delete(name);
      withheld.delete(name);
      disposeQuietly(dispose);
      changed = true;
    } else if (off === withheld.has(name)) {
      // Filed under the other reason, which no longer holds: registered again below.
      mine.delete(name);
      disposeQuietly(dispose);
      changed = true;
    }
  }
  // A session that injects no skills lists again every time: a skill it
  // resolves only since has to be shadowed before dsh draws a catalog from it.
  if (!withholdAll && Array.from(disabled).every((name) => mine.has(name))) return changed;
  let listed;
  try {
    const cwd = await ctx.get("workingDirectory").ensure(agent);
    listed = await skills.list({ scope: agent, cwd });
  } catch (error) {
    ctx.logger.warn("paseo-dsh: skill list unavailable", { sessionId, error });
    return changed;
  }
  for (const entry of Array.isArray(listed) ? listed : []) {
    if (!entry || typeof entry.name !== "string") continue;
    const off = disabled.has(entry.name);
    if ((!withholdAll && !off) || mine.has(entry.name)) continue;
    shadow(entry, off);
    changed = true;
  }
  return changed;
}

// A session's switched-off skills changed, here or in another bridge's
// process: the connector shows it in that session's timeline.
function announceSkillsChange(sessionId, disabled) {
  appendEvent("skills-change", sessionId, { seq: ++skillsSeq, disabled: Array.from(disabled).filter((name) => typeof name === "string").sort() });
}

// The session's Skill tool, off or on. dsh has no switch for one session's
// tool; ctx.tools.restrict is the service its own preset composition uses,
// filed in the agent's scope layer. The tool gone is not the catalog gone
// (see shadowSkills): a session switched off here is shadowed right after,
// and dsh publishes an empty catalog in place of the old one, or none at all
// for a session that started this way.
function setSkillInjection(ctx, agent, injected) {
  const sessionId = agent.session.id;
  const previous = skillDenials.get(sessionId);
  if (injected) {
    skillDenials.delete(sessionId);
    skillsInject.set(sessionId, true);
    if (previous) disposeQuietly(previous);
    return;
  }
  if (previous) {
    skillsInject.set(sessionId, false);
    return;
  }
  // Unknown and scope-local names fail here: dsh refuses, and the caller
  // learns that this session's Skill tool cannot be switched off.
  skillDenials.set(sessionId, agent.ctx.get("tools").restrict({ deny: ["skill"] }));
  skillsInject.set(sessionId, false);
}

// What the connector needs for the Skills setting and list: whether the
// session's dsh has a Skill tool, whether it injects skills, and the skills
// it resolves.
async function skillsSnapshotOf(ctx, agent) {
  const sessionId = agent.session.id;
  // A skill withheld only because the session injects none reads as dsh
  // itself offers it: the list shows each skill's own switch, and whether the
  // session injects at all is the injected field below.
  const withheld = skillWithheld.get(sessionId);
  let toolVisible = skillDenials.has(sessionId);
  let entries = [];
  let failure;
  try {
    const tools = agent.ctx.get("tools");
    if (!toolVisible && tools && typeof tools.get === "function") toolVisible = tools.get("skill", agent) !== undefined;
    const cwd = await ctx.get("workingDirectory").ensure(agent);
    const snapshot = await agent.ctx.get("skills").snapshot({ scope: agent, cwd });
    if (snapshot && Array.isArray(snapshot.skills)) entries = snapshot.skills;
  } catch (error) {
    failure = error && error.message ? error.message : String(error);
    ctx.logger.warn("paseo-dsh: skill catalog unavailable", { sessionId, error });
  }
  return {
    available: toolVisible,
    injected: skillsInject.get(sessionId) !== false,
    skills: entries.filter((entry) => entry && typeof entry.name === "string").map((entry) => ({
      name: entry.name,
      description: typeof entry.description === "string" ? entry.description : "",
      source: typeof entry.source === "string" ? entry.source : "",
      ...(typeof entry.path === "string" ? { path: entry.path } : {}),
      modelInvocable: Boolean(entry.invocation && entry.invocation.modelInvocable) || Boolean(withheld && withheld.has(entry.name)),
      userInvocable: Boolean(entry.invocation && entry.invocation.userInvocable) || Boolean(withheld && withheld.has(entry.name)),
    })),
    ...(failure ? { failure } : {}),
  };
}

// A root agent's skills are published where the connector reads them with the
// session's open response. Paseo closes the process of an idle session within
// moments of opening it, so what is read only in answer to a later request is
// often not read at all.
async function publishSkills(ctx, agent) {
  const snapshot = await skillsSnapshotOf(ctx, agent);
  skillsSnapshots.set(agent.session.id, snapshot);
  writeJsonWhole(skillsCatalogFile, { sessions: Object.fromEntries(skillsSnapshots) });
}

// What the request asks for is applied before this answers, so the answer is
// what the session runs with now.
async function skillsState(ctx, request) {
  const agent = await liveAgent(request.sessionId);
  if (!agent) throw new Error("会话尚未就绪，暂时读不到 skills");
  const listed = Array.isArray(request.disabled);
  // A switch alone leaves the session's list as it runs with it.
  const disabled = listed ? new Set(request.disabled.filter((name) => typeof name === "string")) : listOf(agent);
  if (typeof request.inject === "boolean") setSkillInjection(ctx, agent, request.inject);
  // The shadows follow the switch, and the connector's list: it writes the
  // list before it asks, so a change reaches the asking session's agent here
  // first and the poll finds nothing left to announce for it.
  if (listed || typeof request.inject === "boolean") {
    if (await applySkills(ctx, agent, disabled) && listed) announceSkillsChange(agent.session.id, disabled);
  }
  return skillsSnapshotOf(ctx, agent);
}

// Commands arrive as request files from the connector.
async function processRequests(ctx) {
  if (processingRequests || !requestDir || !responseDir) return;
  processingRequests = true;
  try {
    let names;
    try {
      names = readdirSync(requestDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const path = join(requestDir, name);
      const request = readJson(path);
      rmSync(path, { force: true });
      if (!request || typeof request !== "object") continue;
      const requestId = typeof request.requestId === "string" ? request.requestId : name.slice(0, -5);
      const responseFile = join(responseDir, requestId + ".json");
      try {
        if (request.kind === "command") {
          const agent = permissionAgents.get(request.sessionId);
          const commands = ctx.get("commands");
          if (!agent || !commands || typeof commands.execute !== "function") throw new Error("commands are not available in this preset");
          const controller = new AbortController();
          // The connector's own deadline (130s) fires first and reports a
          // clean failure; this backstop only guards a stuck native command.
          const timer = setTimeout(() => controller.abort(), 150000);
          try {
            const execution = await commands.execute(agent, String(request.line || ""), [], controller.signal);
            writeJson(responseFile, execution
              ? { ok: true, result: execution.result }
              : { ok: false, error: "unknown command" });
          } finally {
            clearTimeout(timer);
          }
        } else if (request.kind === "rewind") {
          const agent = permissionAgents.get(request.sessionId);
          const plan = await performRewind(ctx, agent, request);
          writeJson(responseFile, {
            ok: true,
            result: {
              messageId: plan.messageId,
              cut: plan.cut,
              summary: plan.summary,
              first: plan.first,
              last: plan.last,
            },
          });
        } else if (request.kind === "locate") {
          const agent = permissionAgents.get(request.sessionId);
          writeJson(responseFile, { ok: true, result: { cut: await locateMessage(agent, request) } });
        } else if (request.kind === "team-mode") {
          // Paseo's Team toggle. dsh saves the selection in the root
          // session's log and takes effect before this answers, so the
          // connector reports what the session now runs with.
          const team = teamService(ctx);
          if (!team || typeof team.setEnabled !== "function") {
            throw new Error("当前 dsh 配置未提供智能体团队");
          }
          const agent = await liveAgent(request.sessionId);
          if (!agent) throw new Error("会话尚未就绪，暂时无法切换智能体团队");
          await team.setEnabled(agent, request.enabled === true);
          writeJson(responseFile, {
            ok: true,
            result: { available: true, enabled: team.isEnabled(agent) === true },
          });
          await writeCatalog(ctx);
        } else if (request.kind === "team-state") {
          writeJson(responseFile, { ok: true, result: await teamState(ctx, request.sessionId) });
        } else if (request.kind === "skills-state") {
          writeJson(responseFile, { ok: true, result: await skillsState(ctx, request) });
        } else {
          writeJson(responseFile, { ok: false, error: "unknown bridge request" });
        }
      } catch (error) {
        writeJson(responseFile, { ok: false, error: error && error.message ? error.message : String(error) });
      }
    }
  } finally {
    processingRequests = false;
  }
}

export function apply(ctx) {
  const requested = process.env.DSH_AGENT_PRESET;
  const fallback = PRESETS.has(requested) ? requested : "standard";
  writeCatalog(ctx);
  ptcMirror(ctx);
  eventMirror(ctx);
  streamMirror(ctx);
  fileCheckpoints(ctx);
  questionBridge(ctx);
  // A session that injects no skills keeps its whole catalog away, step by
  // step: a skill its agent resolves only since, after a change of directory
  // or an install, is shadowed before the step's catalog is drawn. dsh draws
  // that after next() returns, so shadowing first is in time whatever order
  // dsh files this listener in.
  try {
    ctx.on("agent/pre-step", async ({ agent }, next) => {
      if (agent && skillsInject.get(agent.session?.id) === false) {
        try {
          await applySkills(ctx, agent, listOf(agent));
        } catch (error) {
          ctx.logger.warn("paseo-dsh: skills could not be applied", { sessionId: agent.session.id, error });
        }
      }
      return next();
    });
  } catch (error) {
    ctx.logger.warn("paseo-dsh: skills step hook unavailable", { error });
  }
  ctx.on("agent/created", async ({ agent }) => {
    const recorded = ctx.sessionProjections.stateOf(agent.session, "agentPreset");
    const preset = typeof recorded === "string" ? recorded : fallback;
    if (!PRESETS.has(preset)) throw new Error("Unsupported dsh agent preset: " + preset);
    if (recorded === preset) await ctx.agentPresets.mount(agent.ctx, preset);
    else await ctx.agentPresets.select(agent, preset);
    permissionAgents.set(agent.session.id, agent);
    await applyPermission(ctx, agent, selectedPermissions()[agent.session.id]);
    await writeCatalog(ctx);
    writeCommandCatalog(ctx);
    // Skills never keep an agent from starting: dsh refused or failed, the
    // agent runs with what it resolves by itself and the log says why. A
    // subagent starts where its parent is, so a session that injects no
    // skills keeps its whole tree free of them.
    const header = agent.session.header;
    const subagent = Boolean(header && header.origin === "subagent");
    try {
      if (subagent && skillsInject.get(header.parentSession) === false) {
        skillsInject.set(agent.session.id, false);
      }
      // A session's process starts as Paseo saved the session, so the first
      // model step already runs that way.
      if (!subagent && !skillsInject.has(agent.session.id)) skillsInject.set(agent.session.id, injectsAtStart());
      await applySkills(ctx, agent, disabledSkills());
    } catch (error) {
      ctx.logger.warn("paseo-dsh: skills could not be applied", { sessionId: agent.session.id, error });
    }
    // The session's Skill tool does not wait on its list.
    try {
      setSkillInjection(ctx, agent, skillsInject.get(agent.session.id) !== false);
      if (!subagent) await publishSkills(ctx, agent);
    } catch (error) {
      ctx.logger.warn("paseo-dsh: skills could not be applied", { sessionId: agent.session.id, error });
    }
  });

  const poll = setInterval(() => {
    pollTick += 1;
    const selections = selectedPermissions();
    for (const entry of permissionAgents) {
      void applyPermission(ctx, entry[1], selections[entry[0]]);
    }
    // A changed list reaches every agent this process hosts, subagents
    // included; the connector turns a change into a timeline notice.
    const disabled = disabledSkills();
    if (disabled !== appliedSkills) {
      appliedSkills = disabled;
      for (const entry of permissionAgents) {
        applySkills(ctx, entry[1], disabled).then((changed) => {
          if (changed) announceSkillsChange(entry[0], disabled);
        }).catch((error) => {
          ctx.logger.warn("paseo-dsh: skills could not be applied", { sessionId: entry[0], error });
        });
      }
    }
    void processRequests(ctx);
    if (pollTick % 10 === 0) writeCommandCatalog(ctx);
  }, 100);
  poll.unref?.();
}`;

// `@deepseek-ai/dsh-tool-cordis/host` registered the cordis inspect
// providers beside the host runner until dsh folded them into the runner and
// stopped exporting the subpath, so the row only loads where it still exists.
const CORDIS_INSPECT_PROVIDERS_ROW = `    - id: paseo-cordis-inspect-providers
      name: "@deepseek-ai/dsh-tool-cordis/host"
`;

const AGENT_PRESET_INTEGRATION_PATCH = `- insert:
    - id: paseo-agent-preset-registry
      name: "@deepseek-ai/dsh-agent-preset-registry"
      config:
        default: standard
    - id: paseo-subagent-model-selection-settings
      name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"
    - id: paseo-cordis-host-runner
      name: "@deepseek-ai/dsh-cordis-host-runner"
${CORDIS_INSPECT_PROVIDERS_ROW}    - id: paseo-agent-preset-selection
      name: ./agent-preset-bridge.js
      inject: [agentPresets, sessionProjections, permissionPresets, sessions]
`;

/** The host rows the acp profile lacks, for the dsh the script came from. */
export function agentPresetIntegrationPatch(script: string): string {
  if (shipsCordisHost(script)) return AGENT_PRESET_INTEGRATION_PATCH;
  return AGENT_PRESET_INTEGRATION_PATCH.replace(CORDIS_INSPECT_PROVIDERS_ROW, "");
}

/**
 * Whether the dsh the script came from still ships the `host` subpath of
 * `@deepseek-ai/dsh-tool-cordis`, read where dsh itself resolves the
 * package: nested under a global install first, then flat beside an npx
 * cache copy or in the desktop app's archive.
 */
function shipsCordisHost(script: string): boolean {
  const dshPackageRoot = dirname(dirname(script));
  const manifests = [
    join(dshPackageRoot, "node_modules", "@deepseek-ai", "dsh-tool-cordis", "package.json"),
    join(dirname(dshPackageRoot), "dsh-tool-cordis", "package.json"),
  ];
  for (const manifest of manifests) {
    try {
      const pkg = JSON.parse((readDshFile(manifest) ?? "").toString("utf8")) as {
        exports?: Record<string, unknown>;
      };
      return "./host" in (pkg.exports ?? {});
    } catch {
      // Not laid out here; try the next place.
    }
  }
  return false;
}

function normalizeModeId(mode: string | undefined): DshModeId {
  if (mode === "ptc" || mode === "minimal" || mode === "cordis") return mode;
  return "standard";
}

function modeById(modeId: string) {
  return DSH_MODES.find((mode) => mode.id === modeId);
}

/**
 * The `${preset}.patch.yml` of `@deepseek-ai/dsh-web-app` shipped with the
 * dsh the script came from. An npx cache flattens every package next to
 * `dsh`, and so does the desktop app inside its archive; a global install
 * keeps dsh's dependencies nested under `dsh/node_modules`. `DSH_WEB_PRESET_ROOT`
 * replaces the lookup with one directory.
 *
 * A patch inside the desktop app's archive is handed to dsh at that path:
 * its `!!js` rows resolve packages from the patch's own location, so a copy
 * elsewhere would not do, and the app's Electron reads the archive.
 */
export function webPresetPatchPath(script: string, preset: DshModeId): string {
  const override = process.env.DSH_WEB_PRESET_ROOT;
  if (override !== undefined) return join(override, `${preset}.patch.yml`);
  const dshPackageRoot = dirname(dirname(script));
  const candidates = [
    join(dirname(dshPackageRoot), "dsh-web-app", "presets", `${preset}.patch.yml`),
    join(dshPackageRoot, "node_modules", "@deepseek-ai", "dsh-web-app", "presets", `${preset}.patch.yml`),
  ];
  return candidates.find((path) => dshFileExists(path)) ?? candidates[0];
}

function presetPatchPaths(script: string, preset: DshModeId, dataDir: string): string[] {
  const localPresetRoot = join(dataDir, "agent-presets");
  mkdirSync(localPresetRoot, { recursive: true });
  writeFileAtomic(join(localPresetRoot, "agent-preset-bridge.js"), AGENT_PRESET_BRIDGE_SOURCE);
  writeFileAtomic(join(localPresetRoot, "cordis.patch.yml"), agentPresetIntegrationPatch(script));
  const paths = [join(localPresetRoot, "cordis.patch.yml"), webPresetPatchPath(script, preset)];
  for (const path of paths) {
    if (!dshFileExists(path)) throw new Error(`dsh preset patch was not found: ${path}`);
  }
  return paths;
}

function dshProfileRoot(profile: string): string {
  const override = profile === "web"
    ? process.env.DSH_WEB_PROFILE_ROOT
    : profile === "acp"
      ? process.env.DSH_ACP_PROFILE_ROOT
      : undefined;
  if (override) return override;
  return join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "profiles", profile);
}

/** The catalog the in-dsh bridge writes for the connector (see its writeCatalog). */
interface BridgeCatalog {
  options: Array<{ value: string; name: string }>;
  defaultPreset?: string;
  sessionPermissions?: Record<string, string>;
  /**
   * dsh's Agent Teams as the bridge sees them. `available` is false in a
   * dsh without the service and unknown (absent) until the bridge has
   * written its catalog; the session open's `team-state` request settles it.
   */
  agentTeam?: { available?: boolean; sessions?: Record<string, boolean> };
}

function readBridgeCatalog(file: string): BridgeCatalog {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      options?: unknown;
      defaultPreset?: unknown;
      sessionPermissions?: unknown;
      agentTeam?: unknown;
    };
    const options = Array.isArray(parsed.options)
      ? parsed.options.filter((option): option is { value: string; name: string } =>
        !!option && typeof option === "object" &&
        typeof (option as { value?: unknown }).value === "string" &&
        typeof (option as { name?: unknown }).name === "string",
      ).map((option) => ({ ...option, name: PERMISSION_LABELS[option.value] ?? option.name }))
      : [];
    if (options.length) {
      return {
        options,
        defaultPreset: typeof parsed.defaultPreset === "string" ? parsed.defaultPreset : undefined,
        sessionPermissions: parsed.sessionPermissions && typeof parsed.sessionPermissions === "object"
          ? parsed.sessionPermissions as Record<string, string>
          : undefined,
        agentTeam: parseTeamCatalog(parsed.agentTeam),
      };
    }
  } catch {
    // Use the built-in preset list when a dsh profile has no catalog bridge yet.
    // dsh composes sessions under workspace-write by default, which the
    // option list alone (ordered read-only first, like dsh's catalog) cannot
    // express.
  }
  return { options: DEFAULT_PERMISSION_OPTIONS, defaultPreset: "workspace-write" };
}

/** The bridge's Agent Teams report; only sessions it saw as enabled count. */
function parseTeamCatalog(value: unknown): BridgeCatalog["agentTeam"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const team = value as { available?: unknown; sessions?: unknown };
  const entries = team.sessions && typeof team.sessions === "object" && !Array.isArray(team.sessions)
    ? Object.entries(team.sessions as Record<string, unknown>).filter(([, enabled]) => enabled === true)
    : [];
  return { available: team.available === true, sessions: Object.fromEntries(entries) as Record<string, boolean> };
}

/** The Team selection a session is shown with: what Paseo last set, else what dsh saved. */
function teamSelectionOf(catalog: BridgeCatalog, sessionId: string, selections: Map<string, boolean>): boolean {
  return selections.get(sessionId) ?? catalog.agentTeam?.sessions?.[sessionId] === true;
}

function teamConfigOption(enabled: boolean): ConfigOption {
  return {
    id: TEAM_SETTING_ID,
    name: TEAM_SETTING_NAME,
    description: TEAM_SETTING_DESCRIPTION,
    category: TEAM_SETTING_CATEGORY,
    type: "select",
    currentValue: String(enabled),
    options: TEAM_SETTING_OPTIONS.map((option) => ({ value: option.value, name: option.name })),
  };
}

/**
 * Read an on/off selection from ACP. The option is a select so Paseo keeps
 * its state on the composer, and ACP sends a select write as a plain string.
 * A boolean is still accepted, because a client that cached the older option
 * shape keeps sending one.
 */
function onOffValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "false") return value === "true";
  return undefined;
}

function skillsConfigOption(injected: boolean): ConfigOption {
  return {
    id: SKILLS_SETTING_ID,
    name: SKILLS_SETTING_NAME,
    description: SKILLS_SETTING_DESCRIPTION,
    category: SKILLS_SETTING_CATEGORY,
    type: "select",
    currentValue: String(injected),
    options: SKILLS_SETTING_OPTIONS.map((option) => ({ value: option.value, name: option.name })),
  };
}

function permissionConfigOption(
  options: Array<{ value: string; name: string }>,
  currentValue: string,
): ConfigOption {
  const selected = options.some((option) => option.value === currentValue)
    ? currentValue
    : options[0]?.value ?? "workspace-write";
  return {
    id: PERMISSION_SETTING_ID,
    name: PERMISSION_SETTING_NAME,
    description: PERMISSION_SETTING_DESCRIPTION,
    category: "dsh_permission_preset",
    type: "select",
    currentValue: selected,
    options: options.map((option) => ({ value: option.value, name: option.name })),
  };
}

function decorateConfigOptions(
  source: unknown,
  permissionOptions: Array<{ value: string; name: string }>,
  currentPermission: string,
  // The Team toggle's value; left out where dsh provides no Agent Teams.
  team?: boolean,
  // The Skills toggle's value; left out where the session's dsh has no skill tool.
  skills?: boolean,
): ConfigOption[] {
  const options = Array.isArray(source) ? source as ConfigOption[] : [];
  const insert = (next: ConfigOption[], setting: ConfigOption): ConfigOption[] => {
    const existing = next.findIndex((option) => option.id === setting.id);
    if (existing === -1) return [...next, setting];
    next[existing] = setting;
    return next;
  };
  const decorated = insert([...options], permissionConfigOption(permissionOptions, currentPermission));
  const withTeam = team === undefined ? decorated : insert(decorated, teamConfigOption(team));
  return skills === undefined ? withTeam : insert(withTeam, skillsConfigOption(skills));
}

/** The bridge's answer to `skills-state`; see skillsState in the bridge source. */
interface BridgeSkills {
  /** The session's dsh has a Skill tool to switch and list. */
  available: boolean;
  injected: boolean;
  skills: DshSkillInfo[];
  /** Why the skills could not all be read; what was read is still listed. */
  failure?: string;
}

function parseBridgeSkills(value: unknown): BridgeSkills {
  const state = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const listed = Array.isArray(state.skills) ? state.skills : [];
  const skills: DshSkillInfo[] = [];
  for (const entry of listed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const skill = entry as Record<string, unknown>;
    if (typeof skill.name !== "string" || !skill.name) continue;
    skills.push({
      name: skill.name,
      description: typeof skill.description === "string" ? skill.description : "",
      source: typeof skill.source === "string" ? skill.source : "",
      ...(typeof skill.path === "string" && skill.path ? { path: skill.path } : {}),
      modelInvocable: skill.modelInvocable === true,
      userInvocable: skill.userInvocable === true,
    });
  }
  return {
    available: state.available === true,
    injected: state.injected !== false,
    skills,
    ...(typeof state.failure === "string" ? { failure: state.failure } : {}),
  };
}

/**
 * The skills the bridge published for each session as it created the
 * session's agent: Paseo closes the process of an idle session moments after
 * opening it, so a state read only in answer to a later request is often not
 * read at all. Empty while it has published none, or while its file is being
 * replaced.
 */
function readSkillsCatalog(file: string): Record<string, BridgeSkills> {
  // Each session's skills with their descriptions; far more than any dsh resolves.
  const maxBytes = 4 * 1024 * 1024;
  let parsed: unknown;
  try {
    if (statSync(file).size > maxBytes) return {};
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  const published = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
  const sessions = published.sessions && typeof published.sessions === "object" && !Array.isArray(published.sessions)
    ? published.sessions as Record<string, unknown>
    : {};
  return Object.fromEntries(Object.entries(sessions).map(([sessionId, state]) => [sessionId, parseBridgeSkills(state)]));
}

function writePermissionSelections(file: string, selections: Map<string, string>): void {
  const temporaryFile = `${file}.tmp`;
  writeFileSync(temporaryFile, JSON.stringify(Object.fromEntries(selections)), { mode: 0o600 });
  renameSync(temporaryFile, file);
}

class ProjectPermissionStore {
  private values: Record<string, string> = {};
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        this.values = Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] =>
          typeof entry[1] === "string",
        ));
      }
    } catch {
      // Start with defaults when no project preferences have been saved.
    }
  }

  get(cwd: string | undefined): string | undefined {
    return cwd ? this.values[projectKey(cwd)] : undefined;
  }

  set(cwd: string | undefined, preset: string): void {
    if (!cwd) return;
    this.values[projectKey(cwd)] = preset;
    mkdirSync(dirname(this.file), { recursive: true });
    const temporaryFile = `${this.file}.tmp`;
    writeFileSync(temporaryFile, `${JSON.stringify(this.values, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporaryFile, this.file);
  }
}

function projectKey(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

function compareVersions(left: number[], right: number[]): number {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

/**
 * Session ids created by Paseo's catalog probes. dsh persists every
 * ACP-created session, so each probe would otherwise linger in the
 * session list (and the dsh web UI). Probes are identified on the wire:
 * real session opens carry `_meta._paseo` (attached by
 * `dshSessionOpenTransformer`), discovery's throwaway `session/new` never
 * does. The marker is only the first guess: a session that is later
 * reopened or prompted is adopted as live and leaves the registry. The
 * registry is persisted so filters survive plugin reloads.
 */
class ProbeRegistry {
  private readonly ids = new Set<string>();
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { ids?: unknown };
      if (Array.isArray(parsed.ids)) {
        for (const id of parsed.ids) {
          if (typeof id === "string") this.ids.add(id);
        }
      }
    } catch {
      // Absent or unreadable registry; start empty.
    }
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  sessionIds(): string[] {
    return [...this.ids];
  }

  add(id: string): void {
    if (this.ids.has(id)) return;
    this.ids.add(id);
    this.persist();
  }

  /** Forget a session that turned out to be real; true when it was listed. */
  delete(id: string): boolean {
    if (!this.ids.delete(id)) return false;
    this.persist();
    return true;
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, `${JSON.stringify({ ids: [...this.ids] }, null, 2)}\n`);
    } catch {
      // Best effort; filtering only degrades after a plugin restart.
    }
  }
}

interface TrackedRequest {
  /** A throwaway session/new from catalog discovery. */
  probe?: boolean;
  /** A session/list response to filter probe sessions out of. */
  list?: boolean;
  /** A session/new or session/resume response whose modes need adapting. */
  session?: boolean;
  /** A regular config-option response that must retain our synthetic setting. */
  config?: boolean;
  /** ACP session id for a request whose response needs synthetic settings. */
  sessionId?: string;
  /** Working directory associated with the native ACP session. */
  cwd?: string;
}

type SelectOption = { value?: unknown; name?: unknown };
type ConfigOption = {
  id?: unknown;
  category?: unknown;
  name?: unknown;
  description?: unknown;
  type?: unknown;
  currentValue?: unknown;
  options?: Array<SelectOption & Record<string, unknown>>;
};

/**
 * dsh's reasoning-effort option includes a "Provider default" entry whose
 * value is the empty string, which Paseo's thinking-option schema rejects
 * (ids must be non-empty). Drop empty-valued entries and re-point an empty
 * current value at "off" (which dsh maps to "send no effort parameter",
 * the same wire behavior as the provider default).
 */
function sanitizeConfigOptions(options: unknown): void {
  if (!Array.isArray(options)) return;
  for (const option of options) {
    const entry = option as ConfigOption;
    if (entry?.category !== "thought_level" || !Array.isArray(entry.options)) continue;
    entry.options = entry.options.filter(
      (candidate) => candidate.value !== "" && candidate.value !== null && candidate.value !== undefined,
    );
    if (entry.currentValue === "" || entry.currentValue === null || entry.currentValue === undefined) {
      const fallback = entry.options.find((candidate) => candidate.value === "off") ?? entry.options[0];
      entry.currentValue = typeof fallback?.value === "string" ? fallback.value : undefined;
    }
  }
}

function describeWireMessage(message: AcpStreamMessage): string {
  if ("method" in message) {
    const id = "id" in message ? ` id=${String(message.id)}` : "";
    const params = "params" in message && message.params !== undefined
      ? ` params=${JSON.stringify(message.params).slice(0, 400)}`
      : " params=<absent>";
    return `${message.method}${id}${params}`;
  }
  if ("error" in message) {
    return `error id=${String(message.id)} ${JSON.stringify(message.error)}`;
  }
  return `result id=${String(message.id)} ${JSON.stringify(message.result).slice(0, 120)}`;
}

/**
 * ACP dsh reports failed tool calls without `rawOutput`. Paseo's timeline
 * schema requires a JSON error for failed tool items, so supply a stable
 * diagnostic before the ACP adapter snapshots the update.
 */
function normalizeFailedToolUpdate(message: AcpStreamMessage): void {
  if (!("method" in message) || message.method !== "session/update" || !("params" in message)) return;
  const params = message.params as { update?: Record<string, unknown> } | undefined;
  const update = params?.update;
  if (
    update?.sessionUpdate === "tool_call_update" &&
    update.status === "failed" &&
    (update.rawOutput === undefined || update.rawOutput === null)
  ) {
    update.rawOutput = { message: "dsh tool call failed without an error payload" };
  }
}

/**
 * Join the text blocks of a dsh content array into the single output string
 * the PTC timeline rows display.
 */
function ptcResultText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is Record<string, unknown> => !!block && typeof block === "object")
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * Extract the printed output of an aggregate run_code tool_call_update. dsh
 * nests the text one level deeper than the dispatch records
 * (`[{type:"content", content:{type:"text", text}}]`) and failed updates may
 * carry a plain object instead.
 */
function aggregateOutputText(content: unknown): string {
  const blocks = Array.isArray(content)
    ? content.filter((block): block is Record<string, unknown> => !!block && typeof block === "object")
    : content && typeof content === "object"
      ? [content as Record<string, unknown>]
      : [];
  const parts: string[] = [];
  for (const block of blocks) {
    if (typeof block.text === "string") {
      parts.push(block.text);
      continue;
    }
    const inner = block.content;
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      const text = (inner as Record<string, unknown>).text;
      if (typeof text === "string") parts.push(text);
    }
    // normalizeFailedToolUpdate supplies {message} for failed calls that
    // carried no content; surface it as the row's error text.
    if (typeof block.message === "string") parts.push(block.message);
  }
  return parts.filter(Boolean).join("\n");
}

/** Parse a dsh rawInput value, which is an object or a JSON string. */
function parseToolInput(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Re-emit one standard dsh tool update as a `dsh/tool/*` vendor
 * notification. dsh reports `kind: "other"` and delivers output in ACP
 * `content` blocks, both of which Paseo's generic adapter cannot turn into a
 * useful row; the transformer rebuilds the structured detail instead.
 * `cwd` is the session's working directory, which a relative file argument
 * is resolved against.
 */
function standardToolNotification(
  update: Record<string, unknown>,
  snapshot: { title?: unknown; rawInput?: unknown } | undefined,
  cwd: string | undefined,
): AcpStreamMessage | undefined {
  const callId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
  if (!callId) return undefined;
  const title = typeof update.title === "string" && update.title
    ? update.title
    : typeof snapshot?.title === "string" ? snapshot.title : undefined;
  const name = title ?? "tool";
  if (update.sessionUpdate === "tool_call") {
    return {
      jsonrpc: "2.0",
      method: DSH_TOOL_CALL_METHOD,
      params: { callId, name, arguments: parseToolInput(update.rawInput) ?? {} },
    };
  }
  const status = typeof update.status === "string" ? update.status : undefined;
  const input = parseToolInput(snapshot?.rawInput) ?? {};
  const file = toolSourceFile(input, cwd);
  return {
    jsonrpc: "2.0",
    method: DSH_TOOL_RESULT_METHOD,
    params: {
      callId,
      name,
      arguments: input,
      status,
      isError: status === "failed",
      output: aggregateOutputText(update.content) || aggregateOutputText(update.rawOutput),
      // dsh sends a result's images inline, beside the text its row shows.
      images: imagesInAcpContent(update.content),
      // Paseo's adapter reads the params as JSON, and a property left
      // `undefined` is not JSON: it would drop the whole notification.
      ...(file ? { file } : {}),
    },
  };
}

/** A PTC program's aggregate `run_code` call, kept for the fallback row. */
interface RunCodeProgram {
  description?: string;
  code?: string;
  output?: string;
  failed?: boolean;
}

/** JSONL record the bridge plugin inside dsh appends per PTC dispatch. */
interface PtcMirrorRecord {
  kind?: unknown;
  sessionId?: unknown;
  data?: Record<string, unknown>;
}

/**
 * What the provider needs from the dsh process hosting one session to serve
 * Paseo's native `session.revert`. Each connector stream registers one target
 * per live dsh session it adopts; the provider looks them up by dsh session
 * id (see dsh-revert.ts).
 */
export interface DshRevertTarget {
  /** Withdraw one user message: it and everything after it leave dsh's context. Rejects with dsh's reason. */
  withdraw(messageId: string): Promise<{ cut: number; summary: string }>;
  /** Event seq before a user message: its turn's writes were checkpointed after it. */
  locate(messageId: string): Promise<number>;
  /** Restore the checkpointed writes recorded after `cut`. */
  revertFiles(cut: number): { undone: string[]; skipped: string[] };
}

/** Revert targets of the live dsh sessions, shared by the provider and every connector stream. */
export type DshRevertRegistry = Map<string, DshRevertTarget>;

/**
 * Spawn `dsh --profile acp` and expose its stdio as an AcpStream.
 *
 * dsh implements ACP v1 with `session/resume` for reattaching persisted
 * sessions, while Paseo's ACP adapter resumes through `session/load` and
 * only enables session persistence when the agent advertises the
 * `loadSession` capability. The stream returned here translates between
 * the two in flight:
 *
 * - initialize responses gain `agentCapabilities.loadSession = true`;
 * - `session/load` requests are rewritten to `session/resume`;
 * - probe sessions from catalog discovery are hidden from `session/list`.
 */
export function createDshConnector(
  log: (message: string, detail?: unknown) => void,
  getLaunchContext?: () => DshSessionLaunchContext | undefined,
  reverts?: DshRevertRegistry,
  // The Skills list every dsh session shares, and the live sessions that resolve it.
  skills?: DshSkillsService,
): AcpConnector {
  const dataDir = join(
    process.env.PASEO_HOME ?? join(process.env.HOME ?? homedir(), ".paseo"),
    "plugin-data",
    "dsh",
  );
  const probes = new ProbeRegistry(join(dataDir, "probe-sessions.json"));
  const projectPermissions = new ProjectPermissionStore(join(dataDir, "project-permissions.json"));

  // Whether a new session starts by injecting skills: what Paseo saved for
  // it, else what the Skills list file says about its model, else on.
  const startsInjecting = (context?: DshSessionLaunchContext): boolean =>
    onOffValue(context?.settings?.[SKILLS_SETTING_ID]) ?? (skills?.injectsByDefault(context?.model) ?? true);

  // Recover probes left behind by a crash or plugin reload. A minute is
  // enough for an in-flight catalog probe to finish; archived Sessions and
  // Workspace members are protected by the cleanup helper. A registered id
  // whose Session was actually used is no probe: it stays listed for good
  // unless it leaves the registry here.
  try {
    const adopted: string[] = [];
    const removed = sweepEmptyProbeSessions(probes.sessionIds(), {
      protectedIds: loadProtectedSessionIds(),
      minAgeMs: 60_000,
      onUsed: (sessionId) => {
        if (probes.delete(sessionId)) adopted.push(sessionId);
      },
    });
    for (const sessionId of removed) log("removed stale catalog probe session", { sessionId });
    for (const sessionId of adopted) log("unregistered a used session from catalog probes", { sessionId });
  } catch (error) {
    log("catalog probe sweep failed", { error: String(error) });
  }

  // Sidecars and control files from crashed or reloaded connectors. Live ones
  // are owned by a running child; anything an hour old is a leftover. The
  // sweep covers every per-connection artifact this plugin creates; before it
  // only matched PTC mirrors, so a daemon crash leaked the rest forever.
  const leftoverPrefixes = [
    "ptc-events-",
    "dsh-events-",
    "permission-control-",
    "permission-catalog-",
    "command-catalog-",
    "plan-control-",
    "file-receipts-conn-",
    "bridge-requests-",
    "bridge-responses-",
  ];
  try {
    for (const file of readdirSync(dataDir)) {
      if (!leftoverPrefixes.some((prefix) => file.startsWith(prefix))) continue;
      const path = join(dataDir, file);
      try {
        const stats = statSync(path);
        if (Date.now() - stats.mtimeMs > 60 * 60_000) {
          rmSync(path, { recursive: true, force: true });
        }
      } catch {
        // Unreadable leftovers are harmless; leave them for the next sweep.
      }
    }
  } catch {
    // dataDir may not exist yet on a fresh install.
  }

  return async (): Promise<AcpStream> => {
    const found = resolveDsh();
    if (!found) {
      throw new Error(
        "dsh was not found. Install the DeepSeek Harness app or @deepseek-ai/dsh globally " +
          "(npm i -g @deepseek-ai/dsh), run `npx @deepseek-ai/dsh web` once so the npx cache exists, " +
          "or set DSH_BIN to the dsh bin script.",
      );
    }
    const { script, source } = found;
    // The desktop app's launcher runs dsh on the runtime the app carries, and
    // replaces itself with that process: the child is dsh itself there, as it
    // is for an install on disk. Everything the app ships sits inside its
    // app.asar, which only that launcher's Electron reads.
    const desktopApp = desktopAppOf(script);
    const command = desktopApp ? join(desktopApp, DESKTOP_LAUNCHER) : resolveNodePath(script);
    const launchContext = getLaunchContext?.();
    // spawn reports a removed working directory as `spawn <node> ENOENT`,
    // which reads as a missing runtime. Name what actually went away.
    const cwd = launchContext?.cwd ?? homedir();
    if (!existsSync(cwd)) {
      log("dsh acp not started", { cwd, reason: "working directory no longer exists" });
      throw new Error(`dsh working directory no longer exists: ${cwd}`);
    }
    const initialMode = normalizeModeId(launchContext?.mode);
    const presetPatches = presetPatchPaths(script, initialMode, dataDir);
    const modelOverlayPath = join(dataDir, "web-models.patch.yml");
    const modelOverlay = resolveModelOverlay(dshProfileRoot("acp"), dshProfileRoot("web"), modelOverlayPath);
    if (modelOverlay.degradedReason) {
      log("web model overlay degraded; spawning with the fallback route", {
        reason: modelOverlay.degradedReason,
        reusedLastGood: modelOverlay.path !== undefined,
      });
    }
    const permissionControlFile = join(dataDir, `permission-control-${randomUUID()}.json`);
    const permissionCatalogFile = join(dataDir, `permission-catalog-${randomUUID()}.json`);
    const ptcEventFile = join(dataDir, `ptc-events-${randomUUID()}.jsonl`);
    const eventFile = join(dataDir, `dsh-events-${randomUUID()}.jsonl`);
    const bridgeId = randomUUID();
    const bridgeRequestDir = join(dataDir, `bridge-requests-${bridgeId}`);
    const bridgeResponseDir = join(dataDir, `bridge-responses-${bridgeId}`);
    const commandCatalogFile = join(dataDir, `command-catalog-${randomUUID()}.json`);
    const receiptFile = join(dataDir, `file-receipts-conn-${bridgeId}.jsonl`);
    const persistentReceiptDir = join(dataDir, "file-receipts");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(bridgeRequestDir, { recursive: true });
    mkdirSync(bridgeResponseDir, { recursive: true });
    writeFileSync(permissionControlFile, "{}", { mode: 0o600 });
    writeFileSync(commandCatalogFile, "{}", { mode: 0o600 });
    writeFileSync(ptcEventFile, "", { mode: 0o600 });
    writeFileSync(eventFile, "", { mode: 0o600 });
    writeFileSync(receiptFile, "", { mode: 0o600 });
    // Paseo's launch env (the agent's PASEO_AGENT_ID, hook and `paseo run --env` overlays)
    // rides on top of the daemon env; the DSH_* assignments below stay the plugin's own.
    const env = { ...process.env, ...launchContext?.env };
    env.DSH_AGENT_PRESET = initialMode;
    env.DSH_PERMISSION_CONTROL_FILE = permissionControlFile;
    env.DSH_PERMISSION_CATALOG_FILE = permissionCatalogFile;
    env.DSH_PTC_EVENT_FILE = ptcEventFile;
    env.DSH_EVENT_FILE = eventFile;
    env.DSH_BRIDGE_REQUEST_DIR = bridgeRequestDir;
    env.DSH_BRIDGE_RESPONSE_DIR = bridgeResponseDir;
    env.DSH_COMMAND_CATALOG_FILE = commandCatalogFile;
    env.DSH_RECEIPT_FILE = receiptFile;
    // The switched-off skills, read by the bridge inside dsh whenever it changes.
    env.DSH_SKILLS_FILE = skills?.file ?? dshSkillsFile();
    // The bridge publishes each session's skills there as it creates the
    // session's agent, and starts the session as Paseo saved it or as its
    // model is set to start.
    const skillsCatalogFile = join(dataDir, `skills-catalog-${randomUUID()}.json`);
    env.DSH_SKILLS_CATALOG_FILE = skillsCatalogFile;
    env.DSH_SKILLS_INJECT = startsInjecting(launchContext) ? "true" : "false";
    log("starting dsh acp", {
      source,
      ...(desktopApp ? { desktopApp } : { node: command }),
      script,
      cwd: launchContext?.cwd,
      agentPreset: initialMode,
      webModels: modelOverlay.ids,
    });
    const patchArgs = [...presetPatches, ...(modelOverlay.path ? [modelOverlay.path] : [])]
      .flatMap((path) => ["--patch", path]);
    const args = ["--profile", "acp", ...patchArgs];
    const child = spawn(command, desktopApp ? args : [script, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      cwd,
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim()) log(line.trim());
      }
    });
    // A failed launch — runtime removed, directory deleted between the check
    // above and the spawn, descriptors exhausted — arrives only as an `error`
    // event on the child. Unheard, it is an uncaught exception that takes the
    // plugin process down with every dsh session it hosts. Later errors (a
    // failed kill, for instance) need nothing beyond the log line.
    const launchFailure = new Promise<Error | undefined>((settleLaunch) => {
      child.once("spawn", () => settleLaunch(undefined));
      child.on("error", (error: Error) => {
        log("dsh acp error", { error: String(error) });
        settleLaunch(error);
      });
    });

    // Catalog discovery opens throwaway sessions through this process. Once
    // it is done, remove their session logs so dsh Web does not accumulate
    // untitled "Ungrouped" rows. The timer covers a long-lived ACP process
    // that never exits after a probe.
    const probeCleanupIds = new Set<string>();
    const cleanupProbe = (sessionId: string): void => {
      if (!probeCleanupIds.has(sessionId)) return;
      try {
        if (removeEmptyProbeSession(sessionId)) {
          probeCleanupIds.delete(sessionId);
          log("cleaned catalog probe session", { sessionId });
        }
      } catch (error) {
        log("catalog probe cleanup failed", { sessionId, error: String(error) });
      }
    };

    const scheduleProbeCleanup = (delayMs: number): void => {
      if (probeCleanupIds.size === 0) return;
      // Give dsh a moment to flush the probe log before unlinking it.
      const timer = setTimeout(() => {
        for (const sessionId of [...probeCleanupIds]) cleanupProbe(sessionId);
      }, delayMs);
      timer.unref();
    };

    // Per-connection sidecars. A failed launch never reaches `exit`, so the
    // teardown at the end of this function removes them as well.
    const removeConnectionFiles = (): void => {
      rmSync(permissionControlFile, { force: true });
      rmSync(permissionCatalogFile, { force: true });
      rmSync(skillsCatalogFile, { force: true });
      rmSync(`${skillsCatalogFile}.tmp`, { force: true });
      rmSync(commandCatalogFile, { force: true });
      rmSync(receiptFile, { force: true });
      rmSync(bridgeRequestDir, { recursive: true, force: true });
      rmSync(bridgeResponseDir, { recursive: true, force: true });
    };
    child.once("exit", (code, signal) => {
      removeConnectionFiles();
      stopPtcMirror();
      stopEventMirror();
      if (child.exitCode !== null || child.signalCode !== null) {
        log("dsh acp exited", { code, signal: signal ?? undefined });
      }
      scheduleProbeCleanup(250);
    });

    const stdinStream = Writable.toWeb(child.stdin) as WritableStream;
    // End the dsh process's input: it drains and exits. This is the one way
    // this side of the stream can end the connection. The SDK holds its own
    // writer on `toAgent` (so `toAgent.close()` only fails), and its ndJson
    // wrapper over stdin has no close hook, so closing it never reaches the
    // process either.
    const endInput = async (): Promise<void> => {
      try {
        await stdinStream.getWriter().close();
      } catch {
        // The process is already gone; the SIGTERM deadline covers the rest.
      }
    };
    const base = ndJsonStream(
      stdinStream,
      Readable.toWeb(child.stdout) as ReadableStream,
    ) as unknown as AcpStream;

    const initializeIds = new Set<string | number>();
    const tracked = new Map<string | number, TrackedRequest>();
    const sessionConfigOptions = new Map<string, ConfigOption[]>();
    const permissionSelections = new Map<string, string>();
    const sessionCwds = new Map<string, string>();
    const launchPermission = launchContext?.settings?.[PERMISSION_SETTING_ID];
    const configuredPermission = typeof launchPermission === "string" ? launchPermission : undefined;
    const currentPermissionFor = (sessionId: string, cwd?: string, catalog = readBridgeCatalog(permissionCatalogFile)) =>
      permissionSelections.get(sessionId) ?? catalog.sessionPermissions?.[sessionId] ?? configuredPermission ??
      projectPermissions.get(cwd) ?? catalog.defaultPreset ?? catalog.options[0]?.value ?? "workspace-write";
    // Agent Teams. `teamSelections` is what each session's toggle last
    // showed and `teamChanges` counts the toggle requests a session received,
    // so a state read that a later change overtakes is discarded. A board is
    // the connector's fold of the task revisions the bridge mirrors.
    const teamSelections = new Map<string, boolean>();
    const teamChanges = new Map<string, number>();
    const teamBoards = new Map<string, DshTeamBoard>();
    // Skills. What each session's toggle last showed, and how many toggle
    // requests it received, so a state read a later change overtakes is
    // discarded. The switched-off skills themselves are the plugin's list.
    const skillsInject = new Map<string, boolean>();
    const skillsChanges = new Map<string, number>();
    // The Paseo session this process was opened for, registered with the
    // Skills list while the connection lives.
    let unhostSkills: (() => void) | undefined;
    let currentMode = initialMode;
    const processMode = initialMode;
    let fromAgentController: { enqueue(chunk: AcpStreamMessage): void } | undefined;
    // toolCallId -> latest tool_call snapshot, used to enrich dsh's minimal
    // session/request_permission requests (see enrichPermissionRequest).
    const toolSnapshots = new Map<string, { title?: unknown; kind?: unknown; rawInput?: unknown }>();
    const isProbeNewSession = (params: unknown): boolean => {
      // The marker is attached by dshSessionOpenTransformer, so a
      // `session/new` without it is catalog discovery's throwaway session.
      const meta = (params as { _meta?: { _paseo?: unknown } } | undefined)?._meta;
      return !(meta && "_paseo" in meta);
    };
    // ACP sessions opened through this connection that are not catalog
    // probes; only their mirrored sidecar records reach Paseo.
    const liveSessions = new Set<string>();
    // Revert targets this stream registered in the shared registry, so
    // teardown removes only the ones it still owns.
    const ownedReverts = new Map<string, DshRevertTarget>();
    // The probe marker is a guess made at session/new. A session that is
    // reopened or prompted is real whatever that request looked like: it
    // must neither stay hidden from the session list nor be swept as an
    // empty probe, and its sidecar records have to reach Paseo.
    const adoptSession = (sessionId: string): void => {
      if (!liveSessions.has(sessionId)) {
        liveSessions.add(sessionId);
        // The newest process hosting a dsh session owns its revert target.
        if (reverts) {
          const target = revertTargetFor(sessionId);
          ownedReverts.set(sessionId, target);
          reverts.set(sessionId, target);
        }
        // Commands may already be in the bridge's catalog by the time the
        // ACP session/new or resume response arrives. Send once now and once
        // after Paseo has emitted session.ready.
        setTimeout(() => refreshCommandCatalog(sessionId), 0);
        setTimeout(() => refreshCommandCatalog(sessionId), 750);
      }
      probeCleanupIds.delete(sessionId);
      if (probes.delete(sessionId)) {
        log("adopted catalog probe as live session", { sessionId });
      }
    };
    // PTC aggregates by toolCallId. The aggregate `run_code` rows are dropped
    // from the wire (their mirrored sub-call rows already cover the program),
    // but a dispatch-free program still needs one fallback row.
    const runCodePrograms = new Map<string, RunCodeProgram>();
    // rootCallIds of aggregates whose sub-call rows were already mirrored.
    const mirroredRootCallIds = new Set<string>();
    let mirroredCallsUnrooted = false;
    let stopPtcMirror: () => void = () => {};
    let stopEventMirror: () => void = () => {};
    // Commands the bridge advertised for each dsh session.
    const sessionCommands = new Map<string, Set<string>>();
    const FALLBACK_COMMANDS = new Set(["plan", "compact", "goal", "permission", "permissions", "model", "feedback", "rewind", "revert-files"]);
    // Mirror requestId -> synthetic tool-call id of the live question form, so
    // a dsh-side wait timeout can dismiss the form Paseo is still showing.
    const questionForms = new Map<string, string>();

    const writer = base.writable.getWriter();
    let writerClosed = false;
    const debugWire = process.env.DSH_DEBUG_WIRE === "1";

    const wireLog = (direction: string, message: AcpStreamMessage) => {
      if (debugWire) console.log(`[dsh-wire ${direction}]`, describeWireMessage(message));
    };

    const toAgent = new WritableStream<AcpStreamMessage>({
      async write(message) {
        wireLog("->agent", message);
        // The ACP adapter settles a question permission as cancelled when its
        // session closes; that response belongs to the plugin, not to dsh.
        if (
          ("result" in message || "error" in message) &&
          typeof message.id === "string" &&
          message.id.startsWith("paseo-question:")
        ) {
          return;
        }
        if ("method" in message && message.method && "id" in message && message.id !== null) {
          if (message.method === "session/prompt") {
            const params = message.params as { sessionId?: unknown; prompt?: Array<{ text?: unknown }> } | undefined;
            // Discovery never gets past session/new, so a prompt is proof the
            // session is real even when its session/new looked like a probe.
            if (typeof params?.sessionId === "string") adoptSession(params.sessionId);
            const promptText = Array.isArray(params?.prompt)
              ? params.prompt.map((part) => typeof part?.text === "string" ? part.text : "").join("")
              : "";
            const line = promptText.trim();
            const match = /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(line);
            const name = match?.[1]?.toLowerCase();
            const argumentText = match?.[2] ?? "";
            if (
              match && name && typeof params?.sessionId === "string" &&
              (sessionCommands.get(params.sessionId)?.has(name) === true || FALLBACK_COMMANDS.has(name))
            ) {
              if (name === "rewind") {
                void runRewindSlash(params.sessionId, argumentText, message.id);
                return;
              }
              if (name === "revert-files") {
                runRevertFilesSlash(params.sessionId, argumentText, message.id);
                return;
              }
              void runBridgeCommand(params.sessionId, line, message.id);
              return;
            }
          }
          if (message.method === "initialize") {
            initializeIds.add(message.id);
          } else if (message.method === "session/new") {
            const params = message.params as { cwd?: unknown } | undefined;
            tracked.set(message.id, {
              session: true,
              probe: isProbeNewSession(message.params),
              cwd: typeof params?.cwd === "string" ? params.cwd : undefined,
            });
          } else if (message.method === "session/resume" || message.method === "session/load") {
            const params = message.params as { sessionId?: unknown; cwd?: unknown } | undefined;
            tracked.set(message.id, {
              session: true,
              sessionId: typeof params?.sessionId === "string" ? params.sessionId : undefined,
              cwd: typeof params?.cwd === "string" ? params.cwd : undefined,
            });
          } else if (message.method === "session/list") {
            tracked.set(message.id, { list: true });
          } else if (message.method === "session/set_config_option") {
            const params = message.params as {
              sessionId?: unknown;
              configId?: unknown;
            } | undefined;
            if (params?.configId !== PERMISSION_SETTING_ID && params?.configId !== TEAM_SETTING_ID
              && params?.configId !== SKILLS_SETTING_ID) {
              tracked.set(message.id, {
                config: true,
                sessionId: typeof params?.sessionId === "string" ? params.sessionId : undefined,
              });
            }
          }

          if (message.method === "session/set_mode") {
            const modeId = (message.params as { modeId?: unknown } | undefined)?.modeId;
            if (typeof modeId === "string" && modeById(modeId)) {
              const requestedMode = normalizeModeId(modeId);
              if (requestedMode !== processMode) {
                fromAgentController?.enqueue({
                  jsonrpc: "2.0",
                  id: message.id,
                  error: {
                    code: -32602,
                    message: "dsh agent presets are composed when the session starts; create a new session to use another mode",
                  },
                });
                return;
              }
              currentMode = requestedMode;
              if (!fromAgentController) throw new Error("dsh ACP stream is not ready for mode changes");
              fromAgentController.enqueue({ jsonrpc: "2.0", id: message.id, result: {} });
              log("changed dsh mode", { mode: currentMode });
              return;
            }
          }

          if (message.method === "session/set_config_option") {
            const params = message.params as {
              sessionId?: unknown;
              configId?: unknown;
              type?: unknown;
              value?: unknown;
            } | undefined;
            if (params?.configId === TEAM_SETTING_ID) {
              // The bridge applies it inside dsh and answers when the
              // selection is saved; the answer is the session's new options.
              const requested = onOffValue(params.value);
              if (typeof params.sessionId !== "string" || requested === undefined) {
                fromAgentController?.enqueue({
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32602, message: "Agent team setting requires a session id and an on/off value" },
                });
                return;
              }
              void setTeamMode(message.id, params.sessionId, requested);
              return;
            }
            if (params?.configId === SKILLS_SETTING_ID) {
              // The bridge switches the tool inside dsh and answers with the
              // session's new options; dsh's refusal fails the request.
              const requested = onOffValue(params.value);
              if (typeof params.sessionId !== "string" || requested === undefined) {
                fromAgentController?.enqueue({
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32602, message: "Skills setting requires a session id and an on/off value" },
                });
                return;
              }
              void setSkillsInject(message.id, params.sessionId, requested);
              return;
            }
            if (params?.configId === PERMISSION_SETTING_ID) {
              if (typeof params.sessionId !== "string" || typeof params.value !== "string") {
                fromAgentController?.enqueue({
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32602, message: "Permission setting requires a session id and preset value" },
                });
                return;
              }
              const catalog = readBridgeCatalog(permissionCatalogFile);
              if (!catalog.options.some((option) => option.value === params.value)) {
                fromAgentController?.enqueue({
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32602, message: `Unsupported dsh permission preset: ${params.value}` },
                });
                return;
              }
              permissionSelections.set(params.sessionId, params.value);
              projectPermissions.set(sessionCwds.get(params.sessionId) ?? launchContext?.cwd, params.value);
              writePermissionSelections(permissionControlFile, permissionSelections);
              const currentOptions = decorateConfigOptions(
                sessionConfigOptions.get(params.sessionId),
                catalog.options,
                params.value,
              );
              sessionConfigOptions.set(params.sessionId, currentOptions);
              fromAgentController?.enqueue({
                jsonrpc: "2.0",
                id: message.id,
                result: { configOptions: currentOptions },
              });
              log("changed dsh permission preset", { sessionId: params.sessionId, preset: params.value });
              return;
            }
          }

          if (message.method === "session/load") {
            log("translated session/load to session/resume");
            message = { ...message, method: "session/resume" };
          }
        }
        if (writerClosed) return;
        await writer.write(message as never);
      },
      async close() {
        // Paseo may keep the ACP process alive after discovery; closing the
        // client stream is the definitive end of the catalog probe.
        scheduleProbeCleanup(250);
        if (writerClosed) return;
        writerClosed = true;
        // The bridge stops answering from here, and dsh takes a moment to
        // exit: a session's skills are read from what it last resolved.
        unhostSkills?.();
        unhostSkills = undefined;
        try {
          await writer.close();
        } catch {
          // The child may already be gone; nothing left to drain.
        }
        // stdin EOF makes dsh drain and exit; enforce a deadline. The sidecar
        // is removed after the deadline too, so a child that never exits
        // cannot leak it (the exit handler normally gets there first).
        const timer = setTimeout(() => child.kill("SIGTERM"), 5_000);
        const sidecarTimer = setTimeout(() => {
          stopPtcMirror();
          stopEventMirror();
          rmSync(bridgeRequestDir, { recursive: true, force: true });
          rmSync(bridgeResponseDir, { recursive: true, force: true });
        }, 5_500);
        sidecarTimer.unref();
        child.once("exit", () => {
          clearTimeout(timer);
          clearTimeout(sidecarTimer);
        });
        await endInput();
      },
      async abort(reason) {
        if (!writerClosed) {
          writerClosed = true;
          try {
            await writer.abort(reason);
          } catch {
            // Ignore; the child is being torn down anyway.
          }
        }
        child.kill("SIGTERM");
      },
    });

    /**
     * Paseo's ACP adapter builds its permission event with
     * `jsonRecord(toolCall.rawInput)`, and its jsonValue helper runs
     * `z.json().parse(value)` — which throws on undefined. dsh sends minimal
     * permission requests carrying only `{toolCallId}`, so the request would
     * fail with "no approval channel is available" before reaching Paseo's
     * UI. Fill in title/kind/rawInput from the observed tool_call update so
     * the prompt both survives and shows the tool's input.
     */
    const enrichPermissionRequest = (message: AcpStreamMessage): void => {
      if (!("method" in message) || message.method !== "session/request_permission") return;
      const params = message.params as
        | { toolCall?: { toolCallId?: unknown; title?: unknown; rawInput?: unknown } }
        | undefined;
      const call = params?.toolCall;
      if (!call || typeof call.toolCallId !== "string") return;
      const snapshot = toolSnapshots.get(call.toolCallId);
      const previewAvailable = enrichPermissionToolCall(call, snapshot);
      log("enriched permission request", {
        toolCallId: call.toolCallId,
        title: call.title,
        previewAvailable,
      });
    };

    /**
     * In PTC mode dsh reports one aggregate `run_code` tool call per program
     * (title "run_code", kind "other"), while the per-tool dispatches only
     * reach the PTC sidecar. Recognize the aggregate's tool_call and any
     * follow-up tool_call_update for a tracked aggregate.
     */
    const isRunCodeAggregate = (update: Record<string, unknown> | undefined): boolean => {
      if (!update) return false;
      if (update.sessionUpdate === "tool_call") {
        const name = update.title ?? update.name;
        return typeof name === "string" && name.toLowerCase() === "run_code";
      }
      return update.sessionUpdate === "tool_call_update" &&
        typeof update.toolCallId === "string" &&
        runCodePrograms.has(update.toolCallId);
    };

    const handleRunCodeAggregate = (sessionId: unknown, update: Record<string, unknown>): void => {
      const toolCallId = update.toolCallId as string;
      if (update.sessionUpdate === "tool_call") {
        const raw = update.rawInput;
        let input: Record<string, unknown> = {};
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          input = raw as Record<string, unknown>;
        } else if (typeof raw === "string") {
          try {
            input = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            // A non-JSON payload leaves the fallback row unlabeled.
          }
        }
        runCodePrograms.set(toolCallId, {
          description: typeof input.description === "string" ? input.description : undefined,
          code: typeof input.code === "string" ? input.code : undefined,
        });
        return;
      }
      const program = runCodePrograms.get(toolCallId);
      if (!program) return;
      const output = aggregateOutputText(update.content) || aggregateOutputText(update.rawOutput);
      if (output) program.output = output;
      if (update.status === "failed") program.failed = true;
      if (update.status !== "completed" && update.status !== "failed") return;
      runCodePrograms.delete(toolCallId);
      // The bridge writes every dispatch record before the program settles;
      // one synchronous drain closes the watcher-latency window so the
      // fallback cannot duplicate already-mirrored rows.
      drainPtcEvents();
      if (mirroredCallsUnrooted || mirroredRootCallIds.has(toolCallId)) return;
      if (typeof sessionId !== "string" || !liveSessions.has(sessionId)) return;
      try {
        fromAgentController?.enqueue({
          jsonrpc: "2.0",
          method: DSH_PTC_RESULT_METHOD,
          params: {
            subCallId: `${toolCallId}:program`,
            rootCallId: toolCallId,
            name: "run_code",
            arguments: { description: program.description, code: program.code },
            isError: program.failed === true,
            output: program.output ?? "",
          },
        });
      } catch {
        // The consumer tore the stream down; the row is dropped with it.
        return;
      }
      log("surfaced ptc program without dispatched tools", {
        toolCallId,
        description: program.description,
      });
    };

    const fromAgent = base.readable.pipeThrough(
      new TransformStream<AcpStreamMessage, AcpStreamMessage>({
        start(controller) {
          fromAgentController = controller;
        },
        transform(message, controller) {
          wireLog("agent->", message);
          normalizeFailedToolUpdate(message);
          if ("method" in message && !("result" in message)) {
            if (message.method === "session/update" && !("id" in message)) {
              const params = message.params as { update?: Record<string, unknown> } | undefined;
              const update = params?.update;
              if (update?.sessionUpdate === "tool_call" && typeof update.toolCallId === "string") {
                toolSnapshots.set(update.toolCallId, {
                  title: update.title,
                  kind: update.kind,
                  rawInput: update.rawInput,
                });
                if (toolSnapshots.size > 500) {
                  const oldest = toolSnapshots.keys().next().value;
                  if (oldest !== undefined) toolSnapshots.delete(oldest);
                }
              }
              if (processMode === "ptc" && isRunCodeAggregate(update)) {
                handleRunCodeAggregate(
                  (message.params as { sessionId?: unknown }).sessionId,
                  update as Record<string, unknown>,
                );
                // Paseo would render the aggregate as an opaque "Run code"
                // JSON row; the mirrored sub-call rows replace it.
                return;
              }
              if (
                processMode !== "ptc" &&
                typeof update?.toolCallId === "string" &&
                (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
              ) {
                const sessionId = (message.params as { sessionId?: unknown }).sessionId;
                if (typeof sessionId === "string" && liveSessions.has(sessionId) && fromAgentController) {
                  const notification = standardToolNotification(
                    update,
                    toolSnapshots.get(update.toolCallId),
                    sessionCwds.get(sessionId),
                  );
                  if (notification) {
                    try {
                      fromAgentController.enqueue(notification);
                    } catch {
                      // The consumer tore the stream down; nothing left to render.
                    }
                    // Paseo's ACP adapter would show the bare tool name and
                    // drop the ACP content output; the vendor row replaces it.
                    return;
                  }
                }
              }
              if (update?.sessionUpdate === "config_option_update") {
                const sessionId = (message.params as { sessionId?: unknown }).sessionId;
                if (typeof sessionId === "string") {
                  const catalog = readBridgeCatalog(permissionCatalogFile);
                  const current = currentPermissionFor(sessionId, sessionCwds.get(sessionId), catalog);
                  const decorated = decorateConfigOptions(
                    update.configOptions,
                    catalog.options,
                    current,
                    catalog.agentTeam?.available === true
                      ? teamSelectionOf(catalog, sessionId, teamSelections)
                      : undefined,
                    skillsInject.get(sessionId),
                  );
                  update.configOptions = decorated;
                  sessionConfigOptions.set(sessionId, decorated);
                }
              }
            } else {
              enrichPermissionRequest(message);
            }
          }
          if ("result" in message && "id" in message && message.id !== null) {
            const result = message.result as
              | {
                  sessionId?: unknown;
                  sessions?: Array<{ sessionId?: unknown }>;
                  configOptions?: unknown;
                  modes?: { availableModes?: Array<Record<string, unknown>>; currentModeId?: string };
                  agentCapabilities?: Record<string, unknown>;
                }
              | undefined;
            if (result && typeof result === "object") {
              sanitizeConfigOptions((result as { configOptions?: unknown }).configOptions);
            }
            if (initializeIds.delete(message.id) && result && typeof result === "object") {
              const capabilities = (result as { agentCapabilities?: Record<string, unknown> })
                .agentCapabilities;
              (result as { agentCapabilities?: Record<string, unknown> }).agentCapabilities = {
                ...capabilities,
                loadSession: true,
              };
            } else if (tracked.has(message.id) && result && typeof result === "object") {
              const request = tracked.get(message.id);
              tracked.delete(message.id);
              if (request?.session) {
                const modes = result.modes ?? {};
                const availableModes = DSH_MODES.map(({ id, name, description }) => ({
                  id,
                  name,
                  description,
                }));
                result.modes = {
                  ...modes,
                  availableModes,
                  currentModeId: currentMode,
                };
                const sessionId = typeof result.sessionId === "string"
                  ? result.sessionId
                  : request.sessionId;
                // Also drops a resumed session that an earlier run filed as a probe.
                if (sessionId && !request.probe) adoptSession(sessionId);
                if (sessionId) {
                  const cwd = request.cwd ?? launchContext?.cwd;
                  if (cwd) sessionCwds.set(sessionId, cwd);
                  const catalog = readBridgeCatalog(permissionCatalogFile);
                  const currentPermission = currentPermissionFor(sessionId, cwd, catalog);
                  permissionSelections.set(sessionId, currentPermission);
                  // The toggle is offered once the bridge says dsh has Agent
                  // Teams; a resumed session shows the selection dsh saved.
                  const team = catalog.agentTeam?.available === true
                    ? teamSelectionOf(catalog, sessionId, teamSelections)
                    : undefined;
                  if (team !== undefined) teamSelections.set(sessionId, team);
                  // The Skills setting opens with what the bridge published as
                  // it created the session's agent: whether this dsh has the
                  // tool, and whether the session injects skills, which the
                  // process already started doing. What it published is kept
                  // for the list shown while the process is closed. Without a
                  // published state the value the process started with is
                  // shown, and the bridge's own answer settles it.
                  const published = sessionId ? readSkillsCatalog(skillsCatalogFile)[sessionId] : undefined;
                  const injected = published ? published.injected : startsInjecting(launchContext);
                  if (!request.probe) skillsInject.set(sessionId, injected);
                  const decorated = decorateConfigOptions(
                    result.configOptions,
                    catalog.options,
                    currentPermission,
                    team,
                    request.probe || (published && !published.available) ? undefined : injected,
                  );
                  result.configOptions = decorated;
                  sessionConfigOptions.set(sessionId, decorated);
                  log("exposed dsh permission setting", { sessionId, currentPermission });
                  if (published && skills) {
                    if (request.probe) skills.note(published.skills);
                    else {
                      skills.remember(launchContext?.paseoSessionId, cwd, {
                        skills: published.skills,
                        injected: published.injected,
                        supported: published.available,
                      });
                    }
                  }
                  // The bridge may still be registering a resumed session
                  // above; its own answer settles the toggles' presence and value.
                  if (!request.probe) {
                    void reconcileTeam(sessionId);
                    if (skills && launchContext?.paseoSessionId) {
                      skills.locate(launchContext.paseoSessionId, cwd);
                      // The Skills list of this agent's composer reads this process.
                      unhostSkills?.();
                      unhostSkills = skills.host(launchContext.paseoSessionId, { list: () => sessionSkills(sessionId) });
                    }
                    if (!published) void reconcileSkills(sessionId, injected);
                  }
                }
              }
              if (request?.config && request.sessionId) {
                const catalog = readBridgeCatalog(permissionCatalogFile);
                const currentPermission = currentPermissionFor(
                  request.sessionId,
                  sessionCwds.get(request.sessionId),
                  catalog,
                );
                const decorated = decorateConfigOptions(
                  result.configOptions,
                  catalog.options,
                  currentPermission,
                  catalog.agentTeam?.available === true
                    ? teamSelectionOf(catalog, request.sessionId, teamSelections)
                    : undefined,
                  skillsInject.get(request.sessionId),
                );
                result.configOptions = decorated;
                sessionConfigOptions.set(request.sessionId, decorated);
              }
              if (request?.probe && typeof result.sessionId === "string") {
                const probeSessionId = result.sessionId;
                probes.add(probeSessionId);
                probeCleanupIds.add(probeSessionId);
                const timer = setTimeout(() => cleanupProbe(probeSessionId), 60_000);
                timer.unref();
                log("hid catalog probe session", { sessionId: probeSessionId });
              }
              if (request?.list && Array.isArray(result.sessions)) {
                const visible = result.sessions
                  .filter((session) => typeof session.sessionId !== "string" || !probes.has(session.sessionId))
                  .map((session) => {
                    const sessionId = session.sessionId;
                    if (typeof sessionId !== "string") return session;
                    // dsh's ACP list carries no title; its projection cache
                    // does, and is far cheaper than replaying each session log.
                    const title = dshSessionTitle(sessionId);
                    const updatedAt = dshSessionLastActivity(sessionId);
                    return {
                      ...session,
                      ...(title ? { title } : {}),
                      ...(updatedAt ? { updatedAt } : {}),
                    };
                  });
                if (visible.length !== result.sessions.length) {
                  log("filtered probe sessions from list", {
                    hidden: result.sessions.length - visible.length,
                  });
                }
                result.sessions = visible;
              }
            }
          }
          controller.enqueue(message);
        },
      }),
    );

    /**
     * Tail the PTC mirror sidecar the bridge plugin inside dsh appends to,
     * and re-emit each record of a live session as a vendor notification.
     * Paseo's ACP adapter routes non-ACP notification methods to the plugin
     * transformer (see ptc-present.ts), which renders one detailed timeline
     * row per sub-call instead of a bare "Run code" aggregate.
     */
    const ptcTail = new SidecarTail(ptcEventFile);
    const emitPtcRecord = (record: PtcMirrorRecord): boolean => {
      if (!fromAgentController) return false;
      if (typeof record.sessionId !== "string" || !liveSessions.has(record.sessionId)) return true;
      const data = record.data;
      if (!data || typeof data.subCallId !== "string" || typeof data.name !== "string") return true;
      const args = data.arguments && typeof data.arguments === "object" && !Array.isArray(data.arguments)
        ? data.arguments as Record<string, unknown>
        : {};
      // As above, a file the call does not name is left out, not sent as `undefined`.
      const file = toolSourceFile(args, sessionCwds.get(record.sessionId));
      try {
        fromAgentController.enqueue({
          jsonrpc: "2.0",
          method: record.kind === "call" ? DSH_PTC_CALL_METHOD : DSH_PTC_RESULT_METHOD,
          params: {
            subCallId: data.subCallId,
            rootCallId: typeof data.rootCallId === "string" ? data.rootCallId : undefined,
            name: data.name,
            arguments: args,
            isError: data.isError === true,
            output: ptcResultText(data.content),
            images: imagesInDshContent(data.content),
            ...(file ? { file } : {}),
          },
        });
      } catch {
        // The consumer tore the stream down; nothing left to mirror for.
        return false;
      }
      if (record.kind === "call") {
        if (typeof data.rootCallId === "string") mirroredRootCallIds.add(data.rootCallId);
        else mirroredCallsUnrooted = true;
      }
      return true;
    };
    const drainPtcEvents = (): void => {
      ptcTail.drain((record) => emitPtcRecord(record as PtcMirrorRecord));
    };
    const ptcWatcher: FSWatcher = watch(ptcEventFile, () => drainPtcEvents());
    // A vanished sidecar (crash cleanup) must not crash the daemon.
    ptcWatcher.on("error", () => {});
    const ptcPoll = setInterval(drainPtcEvents, 250);
    ptcPoll.unref?.();
    let ptcMirrorStopped = false;
    stopPtcMirror = () => {
      if (ptcMirrorStopped) return;
      ptcMirrorStopped = true;
      ptcWatcher.close();
      clearInterval(ptcPoll);
      drainPtcEvents();
      rmSync(ptcEventFile, { force: true });
    };

    // Mirrored dsh events (retries, compaction, jobs, subagents, goals,
    // questions, commands) are re-emitted as one vendor notification kind;
    // dsh-events.ts maps them onto Paseo timeline items and notices.
    const eventTail = new SidecarTail(eventFile);
    const emitEventRecord = (record: SidecarTailRecord): boolean => {
      if (!fromAgentController) return false;
      if (typeof record.sessionId !== "string" || !liveSessions.has(record.sessionId)) return true;
      if (typeof record.kind !== "string") return true;
      const sessionId = record.sessionId;
      const data = record.data && typeof record.data === "object" && !Array.isArray(record.data)
        ? record.data as Record<string, unknown>
        : {};
      // Questions carry a request/answer round trip, so they never become a
      // plain timeline event; the handler emits question cards itself.
      if (record.kind === "question") {
        void handleQuestionEvent(sessionId, data);
        return true;
      }
      if (record.kind === "question-cancelled") {
        const toolCallId = questionForms.get(typeof data.requestId === "string" ? data.requestId : "");
        if (toolCallId) {
          questionForms.delete(typeof data.requestId === "string" ? data.requestId : "");
          cancelDshQuestion(toolCallId);
        }
        // Fall through: the transformer also renders a timeout notice.
      }
      // A task revision becomes the whole board: the connector folds it and
      // the transformer only renders what it is given.
      if (record.kind === "team-task") {
        const task = parseTeamTask(data.task);
        if (!task) return true;
        const board: DshTeamBoard = teamBoards.get(sessionId) ?? new Map();
        foldTeamTask(board, task);
        teamBoards.set(sessionId, board);
        emitDshEvent(sessionId, "team-board", { tasks: [...board.values()] });
        return true;
      }
      try {
        fromAgentController.enqueue({
          jsonrpc: "2.0",
          method: DSH_EVENT_METHOD,
          params: { kind: record.kind, sessionId, data },
        });
      } catch {
        return false;
      }
      return true;
    };
    const drainDshEvents = (): void => {
      eventTail.drain((record) => emitEventRecord(record));
      drainReceipts();
    };
    const eventWatcher: FSWatcher = watch(eventFile, () => drainDshEvents());
    eventWatcher.on("error", () => {});
    const eventPoll = setInterval(drainDshEvents, 250);
    eventPoll.unref?.();
    let eventMirrorStopped = false;
    let bridgeDisposed = false;
    stopEventMirror = () => {
      if (eventMirrorStopped) return;
      eventMirrorStopped = true;
      bridgeDisposed = true;
      eventWatcher.close();
      clearInterval(eventPoll);
      clearInterval(commandPoll);
      drainDshEvents();
      // The bridge that would answer a revert is going away with this process.
      for (const [sessionId, target] of ownedReverts) {
        if (reverts?.get(sessionId) === target) reverts.delete(sessionId);
      }
      ownedReverts.clear();
      // The bridge that would list a session's skills is going away with this process.
      unhostSkills?.();
      unhostSkills = undefined;
      // Unblock questions owned by this connector that are still waiting on
      // a client which just went away.
      cancelAllDshQuestions(bridgeId);
      rmSync(eventFile, { force: true });
    };

    function emitDshEvent(sessionId: string, kind: string, data: Record<string, unknown>): void {
      if (!fromAgentController) return;
      try {
        fromAgentController.enqueue({
          jsonrpc: "2.0",
          method: DSH_EVENT_METHOD,
          params: { kind, sessionId, data },
        });
      } catch {
        // The stream is gone; nothing left to render.
      }
    }

    let commandCatalogSignature = "";
    /** Publish the bridge's command catalog as ACP available_commands. */
    function refreshCommandCatalog(forceSessionId?: string): void {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(readFileSync(commandCatalogFile, "utf8")) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const signature = JSON.stringify(parsed);
      if (signature === commandCatalogSignature && forceSessionId === undefined) return;
      commandCatalogSignature = signature;
      for (const [sessionId, value] of Object.entries(parsed)) {
        if (forceSessionId !== undefined && sessionId !== forceSessionId) continue;
        if (!Array.isArray(value)) continue;
        const commands = value.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object");
        sessionCommands.set(
          sessionId,
          new Set(commands.map((entry) => typeof entry.name === "string" ? entry.name.toLowerCase() : "").filter(Boolean)),
        );
        if (!liveSessions.has(sessionId) || !fromAgentController) continue;
        const availableCommands = commands
          .filter((entry) => typeof entry.name === "string" && entry.name.length > 0)
          .map((entry) => ({
            name: entry.name as string,
            description: typeof entry.description === "string" ? entry.description : "",
            ...(typeof entry.argumentHint === "string" && entry.argumentHint
              ? { input: { hint: entry.argumentHint } }
              : {}),
          }));
        try {
          fromAgentController.enqueue({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands } },
          });
        } catch {
          // The stream is gone; the next pump retries.
        }
      }
    }
    const commandPoll = setInterval(refreshCommandCatalog, 1000);
    commandPoll.unref?.();

    /**
     * Mirror one question card. The adapter parses a vendor notification as
     * JSON and rejects the whole record when a field is `undefined` (the row
     * is lost and a ZodError is logged), so absent fields are left out rather
     * than passed as `undefined`. `detail` is the usual case: dsh questions
     * carry it only sometimes.
     */
    function emitQuestionCard(sessionId: string, data: Record<string, unknown>): void {
      emitDshEvent(
        sessionId,
        "question-card",
        Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
      );
    }

    /** One question becomes one native Paseo permission card. */
    function questionHeader(question: Record<string, unknown>, index: number, used: Set<string>): string {
      const base = (typeof question.header === "string" && question.header.trim())
        ? question.header.trim()
        : (typeof question.question === "string" && question.question.trim())
          ? question.question.trim().slice(0, 40)
          : `问题 ${index + 1}`;
      let header = base;
      let suffix = 2;
      while (used.has(header)) header = `${base} (${suffix++})`;
      used.add(header);
      return header;
    }

    /** Paseo joins selected labels and custom text with ", ". */
    function mapQuestionAnswer(raw: string, labels: string[]): { selected: string[]; custom?: string } {
      if (!raw) return { selected: [] };
      if (labels.includes(raw)) return { selected: [raw] };
      const selected: string[] = [];
      const custom: string[] = [];
      for (const token of raw.split(/,\s+/).map((part) => part.trim()).filter(Boolean)) {
        if (labels.includes(token)) selected.push(token);
        else custom.push(token);
      }
      return { selected, ...(custom.length ? { custom: custom.join(", ") } : {}) };
    }

    async function handleQuestionEvent(sessionId: string, data: Record<string, unknown>): Promise<void> {
      const requestId = typeof data.requestId === "string" ? data.requestId : `q-${randomUUID()}`;
      const questions = Array.isArray(data.questions)
        ? data.questions.filter((question): question is Record<string, unknown> =>
          !!question && typeof question === "object",
        )
        : [];
      if (questions.length === 0) {
        try {
          writeFileSync(join(bridgeResponseDir, `${requestId}.json`), JSON.stringify({ answers: [] }), { mode: 0o600 });
        } catch {
          // The bridge is gone; its question wait will abort with the process.
        }
        return;
      }
      const used = new Set<string>();
      const headers: string[] = [];
      const forms = questions.map((question, index) => {
        const options = Array.isArray(question.options)
          ? question.options
            .filter((option): option is Record<string, unknown> => !!option && typeof option === "object")
            .map((option) => ({
              label: typeof option.label === "string" ? option.label : `选项 ${index + 1}`,
              ...(typeof option.description === "string" ? { description: option.description } : {}),
            }))
          : [];
        const header = questionHeader(question, index, used);
        headers.push(header);
        return {
          header,
          question: typeof question.question === "string" ? question.question : "",
          options,
          multiSelect: question.multiSelect === true,
          allowOther: true,
          allowEmpty: options.length === 0,
        };
      });
      const toolCallId = `paseo-question-${requestId}`;
      questionForms.set(requestId, toolCallId);
      const answersPromise = new Promise<Record<string, string> | undefined>((resolve) => {
        registerDshQuestion(toolCallId, { requestId, scope: bridgeId, resolve });
      });
      for (let index = 0; index < questions.length; index += 1) {
        emitQuestionCard(sessionId, {
          requestId,
          index,
          header: headers[index],
          question: questions[index]!.question,
          detail: questions[index]!.detail,
          status: "running",
        });
      }
      try {
        fromAgentController?.enqueue({
          jsonrpc: "2.0",
          id: `paseo-question:${requestId}`,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: {
              toolCallId,
              title: headers[0] ?? "问题",
              name: "ask_user_question",
              kind: "other",
              status: "pending",
              rawInput: { questions: forms },
            },
            // A dummy allow option lets the wrapper settle the ACP adapter's
            // pending permission after Paseo's question form answers.
            options: [{ optionId: "answer", name: "Answer", kind: "allow_once" }],
          },
        });
      } catch {
        cancelDshQuestion(toolCallId);
      }
      const answerMap = await answersPromise;
      questionForms.delete(requestId);
      const answers = questions.map((question, index) => {
        const header = headers[index]!;
        const raw = answerMap?.[header] ?? "";
        const labels = forms[index]?.options.map((option) => option.label) ?? [];
        return {
          id: typeof question.id === "string" ? question.id : String(index),
          ...mapQuestionAnswer(raw, labels),
        };
      });
      for (let index = 0; index < questions.length; index += 1) {
        const header = headers[index]!;
        emitQuestionCard(sessionId, {
          requestId,
          index,
          header,
          question: questions[index]!.question,
          detail: questions[index]!.detail,
          status: "completed",
          answer: answerMap?.[header] || "跳过",
        });
      }
      try {
        writeFileSync(
          join(bridgeResponseDir, `${requestId}.json`),
          JSON.stringify({ answers }),
          { mode: 0o600 },
        );
      } catch {
        // The bridge is gone; its question wait will abort with the process.
      }
    }

    /** Execute one slash command inside dsh and resolve the ACP prompt. */
    async function runBridgeCommand(sessionId: string, line: string, promptId: string | number): Promise<void> {
      const requestId = `cmd-${randomUUID()}`;
      const requestFile = join(bridgeRequestDir, `${requestId}.json`);
      const responseFile = join(bridgeResponseDir, `${requestId}.json`);
      try {
        writeFileSync(requestFile, JSON.stringify({ kind: "command", requestId, sessionId, line }), { mode: 0o600 });
      } catch (error) {
        log("command request could not be queued", { sessionId, error: String(error) });
        return;
      }
      const deadline = Date.now() + 130_000;
      let response: Record<string, unknown> | undefined;
      while (!bridgeDisposed && Date.now() < deadline) {
        try {
          response = JSON.parse(readFileSync(responseFile, "utf8")) as Record<string, unknown>;
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      rmSync(responseFile, { force: true });
      const result = response && typeof response.result === "object" && !Array.isArray(response.result)
        ? response.result as Record<string, unknown>
        : undefined;
      const failed = !response || response.ok !== true || result?.kind === "error";
      const output = typeof result?.text === "string"
        ? result.text
        : failed
          ? typeof response?.error === "string" ? response.error : "命令执行失败或超时"
          : "";
      emitDshEvent(sessionId, "command-result", {
        requestId,
        line,
        kind: failed ? "error" : "success",
        text: output,
      });
      if (!fromAgentController) return;
      try {
        fromAgentController.enqueue({
          jsonrpc: "2.0",
          id: promptId,
          result: { stopReason: "end_turn" },
        });
      } catch {
        // The prompt is already gone with the stream.
      }
    }

    // ---- Session revert --------------------------------------------------
    // Conversation rewind appends dsh's own replace marker through the
    // bridge; file revert restores byte snapshots the bridge checkpointed.
    // The /rewind and /revert-files slash commands and Paseo's native
    // session.revert (through the registry) both end up here.

    const receiptTail = new SidecarTail(receiptFile);
    const receiptLogPath = (sessionId: string): string => join(persistentReceiptDir, `${sessionId}.jsonl`);

    /** Mirror bridge checkpoints into the per-dsh-session receipt log. */
    const drainReceipts = (): void => {
      receiptTail.drain((record) => {
        const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
        const path = typeof record.path === "string" ? record.path : undefined;
        if (!sessionId || !path) return true;
        try {
          mkdirSync(persistentReceiptDir, { recursive: true });
          appendFileSync(receiptLogPath(sessionId), `${JSON.stringify(record)}\n`);
        } catch (error) {
          log("file receipt could not be persisted", { sessionId, error: String(error) });
        }
        return true;
      });
    };

    function revertFilesFor(
      sessionId: string,
      afterSeq: number | undefined,
      count: number | undefined,
    ): { undone: string[]; skipped: string[] } {
      return revertFilesFromReceiptLog(receiptLogPath(sessionId), afterSeq, count);
    }

    /**
     * Queue one request for the in-dsh bridge and wait for its response file.
     * `options` names a request in its own failures; the defaults are the
     * rewind's.
     */
    async function bridgeRequest(
      kind: "rewind" | "locate" | "team-mode" | "team-state" | "skills-state",
      sessionId: string,
      fields: Record<string, unknown>,
      options: { timeoutMs?: number; timeoutMessage?: string; failedMessage?: string } = {},
    ): Promise<Record<string, unknown>> {
      const requestId = `${kind}-${randomUUID()}`;
      const requestFile = join(bridgeRequestDir, `${requestId}.json`);
      const responseFile = join(bridgeResponseDir, `${requestId}.json`);
      try {
        writeFileSync(
          requestFile,
          JSON.stringify({ kind, requestId, sessionId, ...fields }),
          { mode: 0o600 },
        );
      } catch (error) {
        throw new Error(`回退请求无法排队：${error instanceof Error ? error.message : String(error)}`);
      }
      const deadline = Date.now() + (options.timeoutMs ?? 60_000);
      let response: Record<string, unknown> | undefined;
      while (!bridgeDisposed && Date.now() < deadline) {
        try {
          response = JSON.parse(readFileSync(responseFile, "utf8")) as Record<string, unknown>;
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      rmSync(responseFile, { force: true });
      if (!response) throw new Error(options.timeoutMessage ?? "回退请求超时，会话未改动");
      if (response.ok !== true) {
        const message = typeof response.error === "string"
          ? response.error
          : options.failedMessage ?? "回退失败，会话未改动";
        log(kind.startsWith("team-") ? "team request rejected"
          : kind.startsWith("skills-") ? "skills request rejected"
            : "rewind rejected", { sessionId, kind, error: message });
        throw new Error(message);
      }
      return response;
    }

    /** Ask the in-dsh bridge to append one rewind marker; see performRewind. */
    async function requestBridgeRewind(
      sessionId: string,
      messageId: string | undefined,
      back: number | undefined,
      drop = false,
    ): Promise<{ cut: number; summary: string }> {
      const response = await bridgeRequest("rewind", sessionId, {
        messageId,
        back,
        ...(drop ? { drop: true } : {}),
      });
      const result = response.result as { cut?: unknown; summary?: unknown } | undefined;
      const summary = typeof result?.summary === "string" ? result.summary : "更早的消息";
      log("rewind committed", { sessionId, cut: result?.cut, summary });
      return {
        cut: typeof result?.cut === "number" ? result.cut : -1,
        summary,
      };
    }

    /** Ask the in-dsh bridge where a message's turn starts; see locateMessage. */
    async function requestBridgeLocate(sessionId: string, messageId: string): Promise<number> {
      const result = (await bridgeRequest("locate", sessionId, { messageId })).result as { cut?: unknown } | undefined;
      if (typeof result?.cut !== "number") throw new Error("dsh 未返回这条消息的位置，未做任何改动");
      return result.cut;
    }

    // ---- Agent Teams -------------------------------------------------------
    // dsh owns the selection: the bridge saves it in the root session's log
    // through ctx.agentTeams, so it survives a reopen and dsh Web sees it
    // too. The connector only shows it and reports what dsh answered.

    /**
     * The session's options with this plugin's toggles as given, in the order
     * they follow the permission preset; a toggle that is `undefined` is
     * removed.
     */
    function pluginOptions(sessionId: string, team: boolean | undefined, skills: boolean | undefined): ConfigOption[] {
      const others = (sessionConfigOptions.get(sessionId) ?? [])
        .filter((option) => option.id !== TEAM_SETTING_ID && option.id !== SKILLS_SETTING_ID);
      return [
        ...others,
        ...(team === undefined ? [] : [teamConfigOption(team)]),
        ...(skills === undefined ? [] : [skillsConfigOption(skills)]),
      ];
    }

    /** Push the options a session is shown with as a config_option_update. */
    function publishSessionConfig(sessionId: string): void {
      if (!liveSessions.has(sessionId) || !fromAgentController) return;
      try {
        fromAgentController.enqueue({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: sessionConfigOptions.get(sessionId) ?? [],
            },
          },
        });
      } catch {
        // The stream is gone; nothing is shown any more.
      }
    }

    /** Show the toggle as `enabled`, or drop it when undefined; publish the change. */
    function showTeam(sessionId: string, enabled: boolean | undefined): void {
      sessionConfigOptions.set(sessionId, pluginOptions(sessionId, enabled, skillsInject.get(sessionId)));
      if (enabled === undefined) teamSelections.delete(sessionId);
      else teamSelections.set(sessionId, enabled);
      publishSessionConfig(sessionId);
    }

    /** Fold the board dsh listed for a session under the revisions mirrored since. */
    function seedTeamBoard(sessionId: string, tasks: unknown): void {
      if (!Array.isArray(tasks)) return;
      const board: DshTeamBoard = teamBoards.get(sessionId) ?? new Map();
      for (const value of tasks) {
        const task = parseTeamTask(value);
        if (task && !board.has(task.id)) board.set(task.id, task);
      }
      teamBoards.set(sessionId, board);
    }

    /**
     * Ask the bridge whether dsh offers Agent Teams and which selection a
     * session saved, then correct what the session opened with: the bridge
     * can still be registering a resumed session when its response leaves,
     * so the catalog read there is only a first guess.
     */
    async function reconcileTeam(sessionId: string): Promise<void> {
      const changes = teamChanges.get(sessionId) ?? 0;
      let response: Record<string, unknown> | undefined;
      try {
        response = await bridgeRequest("team-state", sessionId, {}, {
          timeoutMs: 10_000,
          timeoutMessage: "查询智能体团队状态超时",
          failedMessage: "查询智能体团队状态失败",
        });
      } catch {
        // The bridge is gone or silent; the toggle keeps what it opened with.
        return;
      }
      // A toggle request that started meanwhile reports its own outcome.
      if ((teamChanges.get(sessionId) ?? 0) !== changes) return;
      const state = response.result as { available?: unknown; enabled?: unknown; tasks?: unknown } | undefined;
      const available = state?.available === true;
      const enabled = state?.enabled === true;
      seedTeamBoard(sessionId, state?.tasks);
      if (!available) {
        if (teamSelections.has(sessionId)) showTeam(sessionId, undefined);
      } else if (teamSelections.get(sessionId) !== enabled) {
        showTeam(sessionId, enabled);
      }
    }

    /** Answer one config request of ours, with the session's options or the reason it failed. */
    function respondConfig(
      requestId: string | number,
      answer: { result: { configOptions: ConfigOption[] } } | { error: { code: number; message: string } },
    ): void {
      if (!fromAgentController) return;
      try {
        fromAgentController.enqueue({ jsonrpc: "2.0", id: requestId, ...answer });
      } catch {
        // The stream is gone, and so is the request.
      }
    }

    /** Apply Paseo's Team toggle inside dsh, then answer the config request. */
    async function setTeamMode(requestId: string | number, sessionId: string, enabled: boolean): Promise<void> {
      teamChanges.set(sessionId, (teamChanges.get(sessionId) ?? 0) + 1);
      let state: { enabled?: unknown } | undefined;
      try {
        state = (await bridgeRequest("team-mode", sessionId, { enabled }, {
          timeoutMs: 15_000,
          timeoutMessage: "切换智能体团队超时，请重试",
          failedMessage: "切换智能体团队失败",
        })).result as { enabled?: unknown } | undefined;
      } catch (error) {
        respondConfig(requestId, {
          error: {
            code: -32603,
            message: `无法切换智能体团队：${error instanceof Error ? error.message : String(error)}`,
          },
        });
        return;
      }
      const current = state?.enabled === true;
      showTeam(sessionId, current);
      respondConfig(requestId, { result: { configOptions: sessionConfigOptions.get(sessionId) ?? [] } });
      log("changed dsh agent team", { sessionId, enabled: current });
    }

    // ---- Skills -------------------------------------------------------------
    // Which skills are switched off is the plugin's own list, one for every
    // dsh session, and the bridge inside dsh applies it. Each session also
    // has its 注入 Skills switch, which takes the session's Skill tool away
    // and with it the catalog dsh publishes before each model step.

    /** The session's skills from the bridge, which applies `fields` before it answers. */
    async function readSkills(sessionId: string, fields: Record<string, unknown> = {}): Promise<BridgeSkills> {
      const response = await bridgeRequest("skills-state", sessionId, {
        disabled: skills?.disabled() ?? [],
        ...fields,
      }, {
        timeoutMs: 15_000,
        timeoutMessage: "读取 skills 超时",
        failedMessage: "读取 skills 失败",
      });
      return parseBridgeSkills(response.result);
    }

    /** Keeps a state the bridge answered for the list shown while the session's process is closed. */
    function rememberSkills(state: BridgeSkills): void {
      skills?.remember(launchContext?.paseoSessionId, launchContext?.cwd, {
        skills: state.skills,
        injected: state.injected,
        supported: state.available,
      });
    }

    /** The session's skills for its Skills list; what it listed is kept for the list shown with no session open. */
    async function sessionSkills(sessionId: string): Promise<DshSkillsState> {
      const state = await readSkills(sessionId);
      rememberSkills(state);
      if (state.failure) {
        // dsh resolved what it could; one skill it could not read about is no reason to hide the rest.
        if (state.skills.length === 0) throw new Error(state.failure);
        log("skills partly unreadable", { sessionId, error: state.failure });
      }
      return {
        skills: sessionSkillViews(skills?.disabled() ?? [], state.skills),
        injected: state.injected,
        supported: state.available,
      };
    }

    /** Show the toggle as `injected`, or drop it when undefined; publish the change. */
    function showSkills(sessionId: string, injected: boolean | undefined): void {
      if (injected === undefined) skillsInject.delete(sessionId);
      else skillsInject.set(sessionId, injected);
      sessionConfigOptions.set(sessionId, pluginOptions(sessionId, teamSelections.get(sessionId), injected));
      publishSessionConfig(sessionId);
    }

    /**
     * Have the bridge apply the selection a session opened with, and say
     * whether its dsh has a Skill tool: without one there is no toggle.
     */
    async function reconcileSkills(sessionId: string, injected: boolean): Promise<void> {
      const changes = skillsChanges.get(sessionId) ?? 0;
      let state: BridgeSkills | undefined;
      try {
        state = await readSkills(sessionId, { inject: injected });
      } catch (error) {
        log("skills request rejected", { sessionId, error: String(error) });
        // dsh may refuse to switch this session's tool off; what it has is still asked for.
        try {
          state = await readSkills(sessionId);
        } catch {
          // The bridge is gone or silent; the toggle keeps what it opened with.
          return;
        }
      }
      // A toggle request that started meanwhile reports its own outcome.
      if ((skillsChanges.get(sessionId) ?? 0) !== changes) return;
      rememberSkills(state);
      showSkills(sessionId, state.available ? state.injected : undefined);
    }

    /** Switch the session's Skill tool inside dsh, then answer the config request. */
    async function setSkillsInject(requestId: string | number, sessionId: string, enabled: boolean): Promise<void> {
      // The bridge already runs with the state this connector last saw it confirm.
      if (skillsInject.get(sessionId) === enabled) {
        respondConfig(requestId, { result: { configOptions: sessionConfigOptions.get(sessionId) ?? [] } });
        return;
      }
      const change = (skillsChanges.get(sessionId) ?? 0) + 1;
      skillsChanges.set(sessionId, change);
      let state: BridgeSkills;
      try {
        state = await readSkills(sessionId, { inject: enabled });
      } catch (error) {
        respondConfig(requestId, {
          error: {
            code: -32603,
            message: `无法切换 Skills 注入：${error instanceof Error ? error.message : String(error)}`,
          },
        });
        return;
      }
      const current = state.injected;
      rememberSkills(state);
      showSkills(sessionId, state.available ? current : undefined);
      emitDshEvent(sessionId, "skills-inject", { enabled: current, change });
      respondConfig(requestId, { result: { configOptions: sessionConfigOptions.get(sessionId) ?? [] } });
      log("changed dsh skills injection", { sessionId, injected: current });
    }

    /** The provider's handle on one dsh session this process hosts. */
    const revertTargetFor = (sessionId: string): DshRevertTarget => ({
      withdraw: (messageId) => requestBridgeRewind(sessionId, messageId, undefined, true),
      locate: (messageId) => requestBridgeLocate(sessionId, messageId),
      revertFiles: (cut) => revertFilesFor(sessionId, cut, undefined),
    });

    /**
     * Paseo cannot retract already-rendered rows, so after a successful
     * conversation rewind the connector ends this connection; reopening
     * replays the rewound log through history-replay's surface filtering.
     */
    function closeAfterRewind(sessionId: string, summary: string): void {
      emitDshEvent(sessionId, "rewind-applied", { summary });
      const timer = setTimeout(() => {
        void endInput();
      }, 1_500);
      timer.unref();
    }

    /** /rewind [n] — rewind the conversation to the n-th previous user message. */
    async function runRewindSlash(sessionId: string, argumentText: string, promptId: string | number): Promise<void> {
      const back = Number.parseInt(argumentText.trim(), 10);
      try {
        const rewind = await requestBridgeRewind(sessionId, undefined, Number.isFinite(back) && back >= 1 ? back : 1);
        closeAfterRewind(sessionId, rewind.summary);
      } catch (error) {
        emitDshEvent(sessionId, "command-result", {
          requestId: `rewind-${Date.now()}`,
          line: "/rewind",
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      }
      if (!fromAgentController) return;
      try {
        fromAgentController.enqueue({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      } catch {
        // The prompt is already gone with the stream.
      }
    }

    /** /revert-files [n] — undo the last n checkpointed write/edit calls. */
    function runRevertFilesSlash(sessionId: string, argumentText: string, promptId: string | number): void {
      const count = Number.parseInt(argumentText.trim(), 10);
      const files = revertFilesFor(sessionId, undefined, Number.isFinite(count) && count >= 1 ? count : 1);
      emitDshEvent(sessionId, "command-result", {
        requestId: `revert-files-${Date.now()}`,
        line: "/revert-files",
        kind: files.undone.length ? "success" : "error",
        text: describeRevertedFiles(files),
      });
      if (!fromAgentController) return;
      try {
        fromAgentController.enqueue({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      } catch {
        // The prompt is already gone with the stream.
      }
    }

    const failure = await launchFailure;
    if (failure) {
      removeConnectionFiles();
      stopPtcMirror();
      stopEventMirror();
      throw failure;
    }

    return { writable: toAgent, readable: fromAgent };
  };
}

export interface ToolSnapshot {
  title?: unknown;
  kind?: unknown;
  rawInput?: unknown;
}

/**
 * Fill in title/rawInput on a minimal dsh permission request. When no
 * snapshot is available (for example a PTC sub-call whose arguments never
 * arrived as an ACP tool_call), surface an explicit "preview unavailable"
 * notice instead of an empty `{}` object. Returns whether an argument
 * preview exists.
 */
export function enrichPermissionToolCall(
  call: { toolCallId?: unknown; title?: unknown; rawInput?: unknown },
  snapshot: ToolSnapshot | undefined,
): boolean {
  const previewAvailable = call.rawInput !== undefined || snapshot?.rawInput !== undefined;
  if (call.rawInput === undefined) {
    call.rawInput = snapshot?.rawInput !== undefined
      ? snapshot.rawInput
      : { notice: "预览不可用：未捕获到该工具调用的参数快照，请谨慎审批" };
  }
  if (call.title === undefined || call.title === null) {
    call.title = snapshot?.title ?? (previewAvailable ? undefined : "工具调用（预览不可用）");
  }
  return previewAvailable;
}

export interface FileReceipt {
  sessionId?: string;
  path?: string;
  absentBefore?: boolean;
  beforeB64?: string;
  afterDigest?: string;
  seq?: number;
  time?: number;
}

/** A file revert's outcome as one report, for the slash command and Paseo's rewind alike. */
export function describeRevertedFiles(files: { undone: string[]; skipped: string[] }): string {
  return [
    files.undone.length ? `已还原：${files.undone.join("；")}` : "",
    files.skipped.length ? `跳过：${files.skipped.join("；")}` : "",
  ].filter(Boolean).join("\n") || "没有可回滚的文件改动";
}

function loadReceiptsFromLog(logPath: string): FileReceipt[] {
  const receipts: FileReceipt[] = [];
  try {
    const text = readFileSync(logPath, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as FileReceipt;
        if (parsed && typeof parsed === "object") receipts.push(parsed);
      } catch {
        // A partially written trailing line is ignored.
      }
    }
  } catch {
    // No receipts yet for this session.
  }
  return receipts;
}

/**
 * Undo checkpointed write/edit calls newest-first and retire consumed
 * receipts from the log atomically. A digest mismatch or I/O failure breaks
 * the chain for that path alone so externally edited files are never
 * clobbered without blocking unrelated files. With `afterSeq`, only the
 * receipts recorded after that session event are undone; one without its seq
 * cannot be placed relative to the target and is left alone.
 */
export function revertFilesFromReceiptLog(
  logPath: string,
  afterSeq: number | undefined,
  count: number | undefined,
): { undone: string[]; skipped: string[] } {
  const allReceipts = loadReceiptsFromLog(logPath);
  const eligible = allReceipts
    .map((receipt, index) => ({ receipt, index }))
    .filter(({ receipt }) =>
      typeof receipt.path === "string" &&
      receipt.path.startsWith("/") &&
      (afterSeq === undefined || (typeof receipt.seq === "number" && receipt.seq > afterSeq)));
  const targets = count !== undefined ? eligible.slice(-Math.max(1, count)) : eligible;
  const undone: string[] = [];
  const skipped: string[] = [];
  const brokenPaths = new Set<string>();
  const consumed = new Set<number>();

  try {
    for (const { receipt, index } of [...targets].reverse()) {
      const path = receipt.path as string;
      if (brokenPaths.has(path)) {
        skipped.push(`${path}（前置文件已变化，链条中断）`);
        continue;
      }
      try {
        let stat: ReturnType<typeof lstatSync> | undefined;
        try {
          stat = lstatSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (stat?.isSymbolicLink()) {
          brokenPaths.add(path);
          skipped.push(`${path}（符号链接，未回滚）`);
          continue;
        }
        const current = stat
          ? createHash("sha256").update(readFileSync(path)).digest("hex")
          : undefined;
        if (receipt.afterDigest !== undefined && current !== receipt.afterDigest) {
          brokenPaths.add(path);
          skipped.push(`${path}（内容已变化，未回滚）`);
          continue;
        }
        const backupName = () => `${path}.dsh-backup-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
        if (receipt.absentBefore === true) {
          if (current === undefined) {
            // The wanted end state (file absent) already holds.
            consumed.add(index);
            skipped.push(`${path}（已不存在）`);
            continue;
          }
          const backup = backupName();
          renameSync(path, backup);
          consumed.add(index);
          undone.push(`${path}（移至 ${backup}）`);
          continue;
        }
        if (typeof receipt.beforeB64 !== "string") {
          skipped.push(`${path}（无快照）`);
          continue;
        }
        const mode = stat ? Number(stat.mode) & 0o777 : 0o600;
        const staged = `${path}.dsh-restore-${randomUUID()}`;
        writeFileSync(staged, Buffer.from(receipt.beforeB64, "base64"), { mode });
        chmodSync(staged, mode);
        let backup: string | undefined;
        if (current !== undefined) {
          backup = backupName();
          renameSync(path, backup);
        }
        try {
          renameSync(staged, path);
        } catch (error) {
          if (backup) renameSync(backup, path);
          throw error;
        }
        consumed.add(index);
        undone.push(path);
      } catch (error) {
        brokenPaths.add(path);
        skipped.push(`${path}（${error instanceof Error ? error.message : String(error)}）`);
      }
    }
  } finally {
    if (consumed.size > 0) {
      const remaining = allReceipts.filter((_, index) => !consumed.has(index));
      const content = remaining.length > 0
        ? `${remaining.map((receipt) => JSON.stringify(receipt)).join("\n")}\n`
        : "";
      try {
        writeFileAtomic(logPath, content, { mode: 0o600 });
      } catch (error) {
        // The files are restored already; report the stale log instead of
        // hiding the result behind the write failure.
        skipped.push(
          `收据日志更新失败（${error instanceof Error ? error.message : String(error)}），再次回滚时已还原的文件会提示"内容已变化"`,
        );
      }
    }
  }
  return { undone, skipped };
}
