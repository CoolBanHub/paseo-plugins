import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ZcodeSkillView } from "../shared/zcode-skills";
import { usageAccountDataDirectory } from "./usage-account-store";
import { configSources, readJsonFile } from "./zcode-mcp-servers";
import { ZcodeProtocolClient, resolveNodePath, resolveZcodeCliPath } from "./zcode-protocol";

/**
 * Which skills ZCode offers, and how this plugin switches individual ones
 * off: `skill` in ZCode's user config maps the absolute path of a SKILL.md to
 * `{ enable: false }`. ZCode's app-server protocol has no per-session skill
 * selection, so the choice is ZCode's own and its desktop app follows it.
 */

/** One entry of the app-server's `skills/referenceCatalog` result. */
export interface ZcodeSkillEntry {
  /** Absolute path of the skill's SKILL.md, the key config overrides use. */
  path: string;
  name: string;
  description: string;
  scope: "user" | "workspace" | "plugin";
  pluginName?: string;
}

type JsonRecord = Record<string, unknown>;

/** Sends one request to an app-server and returns its result. */
export type ZcodeCatalogRequest = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** The installed ZCode has no `skills/referenceCatalog`. */
export class ZcodeSkillsUnsupportedError extends Error {}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseSkillCatalog(result: Record<string, unknown>): ZcodeSkillEntry[] {
  if (!Array.isArray(result.skills)) return [];
  const skills: ZcodeSkillEntry[] = [];
  for (const raw of result.skills) {
    if (!isRecord(raw) || typeof raw.path !== "string" || !raw.path || typeof raw.name !== "string" || !raw.name) continue;
    skills.push({
      path: raw.path,
      name: raw.name,
      description: typeof raw.description === "string" ? raw.description : "",
      scope: raw.scope === "workspace" || raw.scope === "plugin" ? raw.scope : "user",
      ...(typeof raw.pluginName === "string" && raw.pluginName ? { pluginName: raw.pluginName } : {}),
    });
  }
  return skills;
}

function isUnsupported(error: unknown): boolean {
  return isRecord(error) && (error.code === -32601 || /method not found/i.test(String(error.message)));
}

/**
 * The skills ZCode offers: the catalog a session's app applies now when
 * `sessionId` names one, otherwise a fresh discovery for `cwd`.
 */
export async function requestSkillCatalog(
  request: ZcodeCatalogRequest,
  input: { cwd: string; sessionId?: string },
): Promise<ZcodeSkillEntry[]> {
  try {
    const result = await request("skills/referenceCatalog", {
      workspace: { workspacePath: input.cwd, workspaceKey: input.cwd },
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
    return parseSkillCatalog(result);
  } catch (error) {
    if (isUnsupported(error)) {
      throw new ZcodeSkillsUnsupportedError("当前 ZCode 不支持 skills 目录，请升级 ZCode");
    }
    throw error;
  }
}

export function zcodeUserConfigPath(home: string = homedir()): string {
  return join(home, ".zcode", "cli", "config.json");
}

function zcodeConfigBackupPath(): string {
  return join(usageAccountDataDirectory(), "zcode-config.backup.json");
}

/**
 * The `enable` a config file sets per SKILL.md path. ZCode reads the
 * top-level `skill` map and, as the older spelling, path keys inside
 * `skills`; the latter win, and only absolute paths count.
 */
function skillOverridesOf(path: string): Map<string, boolean> {
  const file = readJsonFile(path);
  const entries = new Map<string, boolean>();
  const add = (section: unknown) => {
    if (!isRecord(section)) return;
    for (const [key, value] of Object.entries(section)) {
      if (!isAbsolute(key) || !isRecord(value) || typeof value.enable !== "boolean") continue;
      entries.set(resolve(key), value.enable);
    }
  };
  if (isRecord(file)) {
    add(file.skill);
    add(file.skills);
  }
  return entries;
}

export interface ZcodeSkillOverrides {
  home: string;
  workingDirectory: string;
  /** `enable` as the user config sets it, by SKILL.md path. */
  user: Map<string, boolean>;
  /** The project config layers, weakest first, and the file that decided each path. */
  project: Map<string, { enable: boolean; config: string }>;
}

/** The skill overrides that apply to a working directory. A project config wins over the user config. */
export function readSkillOverrides(workingDirectory: string, home: string = homedir()): ZcodeSkillOverrides {
  const overrides: ZcodeSkillOverrides = {
    home,
    workingDirectory: resolve(workingDirectory),
    user: new Map(),
    project: new Map(),
  };
  for (const source of configSources(workingDirectory, home)) {
    for (const [path, enable] of skillOverridesOf(source.path)) {
      if (source.scope === "user") overrides.user.set(path, enable);
      else overrides.project.set(path, { enable, config: source.path });
    }
  }
  return overrides;
}

function skillEnable(overrides: ZcodeSkillOverrides, path: string): boolean {
  const project = overrides.project.get(path);
  return project ? project.enable : (overrides.user.get(path) ?? true);
}

const DESCRIPTION_MAX = 300;

/** The frontmatter description of a SKILL.md that is switched off and so absent from the catalog. */
function readSkillDescription(path: string): string {
  try {
    const text = readFileSync(path, "utf8").slice(0, 8192);
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    const line = frontmatter?.[1].match(/^description:[ \t]*(.+?)[ \t]*$/m)?.[1];
    return line ? line.trim().replace(/^["']|["']$/gu, "").slice(0, DESCRIPTION_MAX) : "";
  } catch {
    return "";
  }
}

function under(directory: string, root: string): boolean {
  return directory === root || directory.startsWith(root + sep);
}

function abbreviateHome(directory: string, home: string): string {
  return under(directory, home) ? `~${directory.slice(home.length)}` : directory;
}

/** The file a SKILL.md path leads to; a path that cannot be resolved is taken as it is. */
function realFileOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Whether a path is a link itself, or sits in a directory that is one. */
function isLinked(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink() || lstatSync(dirname(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * One skill reached by several paths, as when a directory links to another
 * that ZCode scans as well: ZCode lists it once per path and gives the model
 * each, while a switch-off under any path takes the whole skill away. So the
 * skill is one row, and its switch is read as off when any of its paths is.
 */
function skillView(paths: readonly string[], skill: Omit<ZcodeSkillEntry, "path">, overrides: ZcodeSkillOverrides): ZcodeSkillView {
  const home = overrides.home;
  const [path, ...others] = paths;
  const directory = dirname(path);
  const project = paths.filter((entry) => overrides.project.has(entry));
  // A project config decides the skill wherever it sets it; elsewhere every path counts.
  const enabled = (project.length > 0 ? project : paths).every((entry) => skillEnable(overrides, entry));
  let source: ZcodeSkillView["source"];
  if (skill.scope === "plugin") source = "plugin";
  else if (skill.scope === "workspace") source = "workspace";
  else if (under(directory, join(home, ".zcode", "skills"))) source = "zcode";
  else if (under(directory, join(home, ".agents", "skills"))) source = "agents";
  else source = "user";
  return {
    path,
    name: skill.name,
    description: skill.description,
    source,
    location: abbreviateHome(directory, home),
    duplicates: others.map((entry) => ({ path: entry, location: abbreviateHome(dirname(entry), home) })),
    pluginName: skill.pluginName ?? null,
    enabled,
    disabledBy: enabled ? null
      : project.some((entry) => overrides.project.get(entry)?.enable === false) ? "project" : "user",
    projectControlled: project.length > 0,
  };
}

/**
 * The list shown for a catalog. A switched-off skill is absent from every
 * catalog, so one whose file still exists is listed from the config alone.
 * Paths that lead to one file are one skill; where one of them is the file's
 * own place and another leads to it through a link, the file's own leads.
 */
export function buildSkillViews(
  catalog: readonly ZcodeSkillEntry[],
  overrides: ZcodeSkillOverrides,
): ZcodeSkillView[] {
  const entries = new Map<string, Omit<ZcodeSkillEntry, "path">>();
  for (const { path, ...rest } of catalog) entries.set(path, rest);
  for (const path of new Set([...overrides.user.keys(), ...overrides.project.keys()])) {
    if (entries.has(path) || !existsSync(path)) continue;
    entries.set(path, {
      name: basename(dirname(path)),
      description: readSkillDescription(path),
      scope: under(path, overrides.workingDirectory) ? "workspace" : "user",
    });
  }
  const files = new Map<string, string[]>();
  for (const path of entries.keys()) {
    const file = realFileOf(path);
    const paths = files.get(file) ?? [];
    paths.push(path);
    files.set(file, paths);
  }
  const views: ZcodeSkillView[] = [];
  for (const paths of files.values()) {
    const lead = paths.find((path) => !isLinked(path)) ?? paths[0];
    const ordered = [lead, ...paths.filter((path) => path !== lead)];
    views.push(skillView(ordered, entries.get(lead)!, overrides));
  }
  return views.sort((left, right) =>
    left.name.localeCompare(right.name) || left.location.localeCompare(right.location));
}

/** Whether the catalog a session applies still differs from what the config says. */
export function sessionSkillsPending(skills: readonly ZcodeSkillView[], applied: readonly ZcodeSkillEntry[]): boolean {
  const expected = new Set(skills
    .filter((skill) => skill.enabled)
    .flatMap((skill) => [skill.path, ...skill.duplicates.map((copy) => copy.path)]));
  const actual = new Set(applied.map((skill) => skill.path));
  return [...expected].some((path) => !actual.has(path)) || [...actual].some((path) => !expected.has(path));
}

let writes: Promise<void> = Promise.resolve();

/**
 * Replaces the skills switched off in ZCode's user config. Everything else
 * in the file is kept as it was, a copy of the first file this plugin changes
 * is kept under the plugin's data directory, and a file that is not a JSON
 * object is left alone. Calls are made one after another.
 */
export function saveUserSkillOverrides(disabled: readonly string[], home: string = homedir()): Promise<void> {
  const run = writes.then(() => writeUserSkillOverrides(disabled, home));
  writes = run.catch(() => undefined);
  return run;
}

async function writeUserSkillOverrides(disabled: readonly string[], home: string): Promise<void> {
  const path = zcodeUserConfigPath(home);
  let original: string | undefined;
  try {
    original = await readFile(path, "utf8");
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  let config: JsonRecord = {};
  let mode = 0o600;
  if (original !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(original);
    } catch (error) {
      throw new Error(`ZCode 配置文件不是合法 JSON，未做修改：${path}（${failureMessage(error)}）`);
    }
    if (!isRecord(parsed)) throw new Error(`ZCode 配置文件的内容不是 JSON 对象，未做修改：${path}`);
    config = parsed;
    mode = (await stat(path)).mode & 0o777;
    const backup = zcodeConfigBackupPath();
    if (!existsSync(backup)) {
      await mkdir(dirname(backup), { recursive: true, mode: 0o700 });
      await copyFile(path, backup);
      await chmod(backup, 0o600);
    }
  }
  const before = JSON.stringify(config);

  // Overrides written as path keys of `skills` move to the `skill` map, so
  // one place holds the setting.
  const previous: JsonRecord = {};
  if (isRecord(config.skills)) {
    const rest = { ...config.skills };
    for (const [key, value] of Object.entries(rest)) {
      if (!isAbsolute(key) || !isRecord(value) || typeof value.enable !== "boolean") continue;
      previous[key] = { enable: value.enable };
      delete rest[key];
    }
    if (Object.keys(rest).length > 0) config.skills = rest;
    else delete config.skills;
  }
  if (isRecord(config.skill)) Object.assign(previous, config.skill);
  const hadSkill = "skill" in config;

  const wanted = new Set(disabled.map((entry) => resolve(entry)));
  const next: JsonRecord = {};
  for (const [key, value] of Object.entries(previous)) {
    const off = isRecord(value) && value.enable === false;
    if (wanted.delete(resolve(key))) next[key] = { enable: false };
    // An explicit re-enable stays as written; a switch-off that is gone goes.
    else if (!off) next[key] = value;
  }
  for (const entry of wanted) next[entry] = { enable: false };
  if (hadSkill || Object.keys(next).length > 0) config.skill = next;

  if (JSON.stringify(config) === before) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.paseo-${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode });
    await chmod(temporary, mode);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** A live session, for the list its composer shows. */
export interface ZcodeSkillsSession {
  cwd: string;
  /** `session`: what the session's app offers now. `workspace`: a fresh discovery for its directory. */
  catalog(view: "session" | "workspace"): Promise<ZcodeSkillEntry[]>;
  /** The state of the session's 注入 Skills switch; a session that injects no skills has no list to follow. */
  injected?(): boolean;
}

export interface ZcodeSkillsListResult {
  skills: ZcodeSkillView[];
  pending: boolean;
  /** Null when the list is not a session's. */
  injected: boolean | null;
  supported: boolean;
}

/** Which skills to list: a session's, a directory's, or the ones every workspace gets. */
export interface ZcodeSkillsTarget {
  sessionId?: string;
  cwd?: string;
}

/** One app-server for catalogs asked for without a session; closed afterwards. */
export interface ZcodeTemporaryRequest {
  request: ZcodeCatalogRequest;
  close(): Promise<void>;
}

/**
 * The sessions and app-servers the Skills RPCs read. A connection registers
 * its sessions as they open and its app-server while it is alive; a catalog
 * asked for without a session, as the settings screen does, uses any of
 * those app-servers or a short-lived one.
 */
export class ZcodeSkillsRegistry {
  private readonly sessions = new Map<string, ZcodeSkillsSession>();
  private readonly requesters = new Set<ZcodeCatalogRequest>();
  private readonly home: string;
  private readonly temporaryRequest: (() => Promise<ZcodeTemporaryRequest>) | undefined;

  constructor(options: {
    home?: string;
    /** Omit for the real app-server; `null` where tests have no ZCode to start. */
    temporaryRequest?: (() => Promise<ZcodeTemporaryRequest>) | null;
  } = {}) {
    this.home = options.home ?? homedir();
    this.temporaryRequest = options.temporaryRequest === null ? undefined : options.temporaryRequest ?? temporaryProtocolRequest;
  }

  registerSession(sessionId: string, session: ZcodeSkillsSession): void {
    this.sessions.set(sessionId, session);
  }

  unregisterSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Returns the requester's remover. */
  addRequester(request: ZcodeCatalogRequest): () => void {
    this.requesters.add(request);
    return () => this.requesters.delete(request);
  }

  /**
   * A session the daemon still holds is read through its own app-server. One
   * it no longer holds, after a reload say, falls back to its directory, which
   * shows what ZCode offers there and not what the session applies.
   */
  private target(input: ZcodeSkillsTarget): { session?: ZcodeSkillsSession; cwd: string } {
    const session = input.sessionId === undefined ? undefined : this.sessions.get(input.sessionId);
    if (input.sessionId !== undefined && !session && !input.cwd) {
      throw new Error("会话尚未打开，读不到它的 skills 目录");
    }
    return { ...(session ? { session } : {}), cwd: session?.cwd ?? (input.cwd ? resolve(input.cwd) : this.home) };
  }

  async list(input: ZcodeSkillsTarget = {}): Promise<ZcodeSkillsListResult> {
    const { session, cwd } = this.target(input);
    let fresh: ZcodeSkillEntry[];
    let applied: ZcodeSkillEntry[] | undefined;
    try {
      [fresh, applied] = await Promise.all([
        session ? session.catalog("workspace") : this.catalogFor(cwd),
        session ? session.catalog("session") : Promise.resolve(undefined),
      ]);
    } catch (error) {
      if (error instanceof ZcodeSkillsUnsupportedError) {
        return { skills: [], pending: false, injected: null, supported: false };
      }
      throw error;
    }
    const overrides = readSkillOverrides(cwd, this.home);
    // A session's catalog can keep a skill for a few seconds after its file is
    // deleted; one whose SKILL.md is gone is no longer a skill ZCode can load.
    const present = (entries: readonly ZcodeSkillEntry[]) => entries.filter((entry) => existsSync(entry.path));
    const freshSkills = present(fresh);
    const appliedSkills = applied === undefined ? undefined : present(applied);
    const skills = buildSkillViews([...freshSkills, ...(appliedSkills ?? [])], overrides);
    // Without the Skill tool a session applies no list at all, whatever its catalog says.
    const pending = appliedSkills !== undefined && (session?.injected?.() ?? true) && sessionSkillsPending(skills, appliedSkills);
    return { skills, pending, injected: session ? (session.injected?.() ?? true) : null, supported: true };
  }

  /** Writes the switched-off skills, then reads the list back. */
  async save(input: ZcodeSkillsTarget & { disabledPaths: readonly string[] }): Promise<ZcodeSkillsListResult> {
    const { cwd } = this.target(input);
    for (const path of input.disabledPaths) {
      if (!isAbsolute(path)) throw new Error(`skill 路径必须是绝对路径：${path}`);
    }
    // A project config decides its own skills; the user config cannot move them,
    // whichever of a skill's paths it sets.
    const projectFiles = new Set([...readSkillOverrides(cwd, this.home).project.keys()].map(realFileOf));
    const disabled = [...new Set(input.disabledPaths.map((entry) => resolve(entry)))]
      .filter((entry) => !projectFiles.has(realFileOf(entry)));
    await saveUserSkillOverrides(disabled, this.home);
    return this.list(input);
  }

  private async catalogFor(cwd: string): Promise<ZcodeSkillEntry[]> {
    const requester = this.requesters.values().next().value;
    if (requester) return requestSkillCatalog(requester, { cwd });
    if (!this.temporaryRequest) throw new Error("没有打开的 ZCode 会话，读不到 skills 目录");
    const temporary = await this.temporaryRequest();
    try {
      return await requestSkillCatalog(temporary.request, { cwd });
    } finally {
      await temporary.close();
    }
  }
}

/** Starts an app-server for one catalog request, the way the provider starts its own. */
async function temporaryProtocolRequest(): Promise<ZcodeTemporaryRequest> {
  const cliPath = resolveZcodeCliPath();
  if (!cliPath) throw new Error("未找到 ZCode CLI。请安装 ZCode 桌面版，或把 ZCODE_CLI_PATH 指向 zcode.cjs");
  const cwd = usageAccountDataDirectory();
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const client = new ZcodeProtocolClient({ cliPath, nodePath: resolveNodePath(), cwd });
  return {
    request: (method, params) => client.requestOk(method, params, 30_000),
    close: () => client.close(),
  };
}
