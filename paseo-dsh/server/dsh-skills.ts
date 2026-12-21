import { mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AcpVendorUpdate } from "@getpaseo/plugin/server/acp";
import type { DshSkillView } from "../shared/dsh-skills";
import { writeFileAtomic } from "./atomic-file.ts";

/**
 * Which skills are switched off for dsh, what each one is, and which models
 * start their sessions without any. dsh's ACP interface has no per-session
 * skill selection, so the list is this plugin's own and every dsh session
 * applies it: each bridge reads the file, and a session's Skills list is only
 * what that list says against what the session's dsh resolves now.
 */

/** One skill as the bridge inside dsh reports it. */
export interface DshSkillInfo {
  name: string;
  description: string;
  source: string;
  /** The skill's instruction file; absent for a skill without one. */
  path?: string;
  modelInvocable: boolean;
  userInvocable: boolean;
}

/** What sessions have reported about a skill, for a list shown with no session open. */
export interface DshKnownSkill {
  description: string;
  source: string;
  location: string;
}

/** A session's skills as its dsh resolves them now. */
export interface DshSkillsState {
  skills: DshSkillView[];
  /** Whether the session injects its skills at all. */
  injected: boolean;
  /** False when the session's dsh has no skill tool to switch or list. */
  supported: boolean;
}

export interface DshSkillsListResult extends Omit<DshSkillsState, "injected"> {
  /** True for what a live session resolves now, false for the skills sessions have reported. */
  live: boolean;
  /** Null when the list is not a session's. */
  injected: boolean | null;
}

type SkillsFile = {
  version: 1;
  disabled: string[];
  known: Record<string, DshKnownSkill>;
  /** The models whose sessions start with skills switched off; see `modelStartsWithoutSkills`. */
  skillsOffModels: string[];
};

/** dsh's own skill-name grammar, so a name the list stores is one dsh can resolve. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 128;
const MODEL_MAX = 200;
const LIST_MAX = 2000;
const DESCRIPTION_MAX = 1000;
const SOURCE_MAX = 64;
const LOCATION_MAX = 4096;

export function isSkillName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= NAME_MAX && SKILL_NAME.test(value);
}

/** One entry of the models list: a model or provider name, as Paseo or dsh spells it. */
function isModelName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MODEL_MAX;
}

/**
 * Whether a model is on the list of those whose sessions start with skills
 * switched off. Paseo names a dsh model by its provider and its model id
 * together, as a JSON pair (`["qwen4","qwen4"]`), so an entry matches the
 * whole name or either part: `qwen4` is enough for that model, and a
 * provider's name takes in every model of its own.
 */
export function modelStartsWithoutSkills(skillsOffModels: readonly string[], model: string | undefined): boolean {
  if (!model?.trim()) return false;
  let names = [model];
  try {
    const pair: unknown = JSON.parse(model);
    if (Array.isArray(pair)) names = names.concat(pair.filter((part): part is string => typeof part === "string"));
  } catch {
    // A name that is not a pair is matched as it is.
  }
  const listed = new Set(skillsOffModels.map((entry) => entry.trim().toLowerCase()));
  return names.some((name) => listed.has(name.trim().toLowerCase()));
}

/** The list file, beside the plugin's other dsh data. */
export function dshSkillsFile(explicit?: string): string {
  const home = process.env.PASEO_HOME?.trim() || join(process.env.HOME ?? homedir(), ".paseo");
  return explicit ?? join(home, "plugin-data", "dsh", "skills.json");
}

function clip(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function parseFile(value: unknown): SkillsFile {
  const file = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const disabled = Array.isArray(file.disabled) ? file.disabled.filter(isSkillName) : [];
  const skillsOffModels = Array.isArray(file.skillsOffModels) ? file.skillsOffModels.filter(isModelName).map((name) => name.trim()) : [];
  const known: Record<string, DshKnownSkill> = {};
  const reported = file.known && typeof file.known === "object" && !Array.isArray(file.known) ? file.known as Record<string, unknown> : {};
  for (const [name, entry] of Object.entries(reported)) {
    if (!isSkillName(name) || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const skill = entry as Record<string, unknown>;
    known[name] = {
      description: clip(skill.description, DESCRIPTION_MAX),
      source: clip(skill.source, SOURCE_MAX),
      location: clip(skill.location, LOCATION_MAX),
    };
  }
  return {
    version: 1,
    disabled: [...new Set(disabled)].slice(0, LIST_MAX),
    known,
    skillsOffModels: [...new Set(skillsOffModels)].slice(0, LIST_MAX),
  };
}

function homeDirectory(): string {
  return process.env.HOME || homedir();
}

/** A path with the home directory written as `~`, the way the list shows it. */
export function abbreviateHome(path: string): string {
  const home = homeDirectory();
  return path === home || path.startsWith(home + "/") ? `~${path.slice(home.length)}` : path;
}

/** The absolute path of a skill location the list wrote with `~`; undefined when it is neither. */
function absoluteLocation(location: string): string | undefined {
  if (location === "~") return homeDirectory();
  if (location.startsWith("~/")) return join(homeDirectory(), location.slice(2));
  return location.startsWith("/") ? location : undefined;
}

/** True when a skill's instruction file is gone; an unreadable path is not called gone. */
export function skillFileGone(location: string): boolean {
  if (!location) return false;
  const path = absoluteLocation(location);
  if (!path) return false;
  try {
    statSync(path);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

function write(file: string, value: SkillsFile): void {
  // The list can be changed before any dsh session has created the directory.
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

const byName = (left: DshSkillView, right: DshSkillView) => left.name.localeCompare(right.name);

const DISABLED_TEXT_MAX = 400;

/** A change of the switched-off skills, as every open dsh session shows it. */
export function skillsChangeUpdate(sessionId: string, disabled: readonly string[], seq?: number): AcpVendorUpdate[] {
  const names = disabled.join("、");
  return [{
    type: "notice",
    notice: {
      id: `dsh:skills:${sessionId}${seq !== undefined ? `:${seq}` : ""}`,
      severity: "info",
      title: "Skills",
      description: names
        ? `已停用：${names.length > DISABLED_TEXT_MAX ? `${names.slice(0, DISABLED_TEXT_MAX)}…` : names}`
        : "停用的 skills 已全部恢复",
    },
  }];
}

/** The session's 注入 Skills switch, flipped from its composer. */
export function skillsInjectUpdate(sessionId: string, injected: boolean, change?: number): AcpVendorUpdate[] {
  return [{
    type: "notice",
    notice: {
      id: `dsh:skills-inject:${sessionId}${change !== undefined ? `:${change}` : ""}`,
      severity: "info",
      title: "注入 Skills",
      description: injected
        ? "已开启：下一步模型请求起恢复 skills 清单"
        : "已关闭：下一步模型请求起不再提供 skills 清单和 Skill 工具",
    },
  }];
}

/**
 * A session's list: this plugin's switches against what its dsh resolves now.
 * A skill is `active` when dsh offers it to the model, which a switched-off
 * skill is not, and one dsh keeps to itself is not either.
 */
export function sessionSkillViews(disabled: readonly string[], skills: readonly DshSkillInfo[]): DshSkillView[] {
  const off = new Set(disabled);
  return skills.filter((skill) => isSkillName(skill.name)).map((skill) => ({
    name: skill.name,
    description: skill.description,
    source: skill.source,
    location: skill.path ? abbreviateHome(skill.path) : "",
    enabled: !off.has(skill.name),
    active: skill.modelInvocable,
  })).sort(byName);
}

/**
 * The list with no session open: what sessions have reported, each offered to
 * the model unless it is switched off. A switched-off name nothing reported
 * is still listed, so it can be switched on again.
 */
export function knownSkillViews(file: SkillsFile): DshSkillView[] {
  const off = new Set(file.disabled);
  const views = new Map<string, DshSkillView>();
  for (const name of file.disabled) {
    views.set(name, { name, description: "", source: "", location: "", enabled: false, active: false });
  }
  for (const [name, known] of Object.entries(file.known)) {
    views.set(name, { name, ...known, enabled: !off.has(name), active: !off.has(name) });
  }
  return [...views.values()].sort(byName);
}

/** The switched-off skills, and what sessions have reported about each skill. */
export class DshSkillsStore {
  /** The list file, which every bridge inside a dsh process reads. */
  readonly file: string;

  constructor(file: string = dshSkillsFile()) {
    this.file = file;
  }

  read(): SkillsFile {
    try {
      return parseFile(JSON.parse(readFileSync(this.file, "utf8")));
    } catch {
      // Absent or unreadable: nothing is switched off yet.
      return { version: 1, disabled: [], known: {}, skillsOffModels: [] };
    }
  }

  /** Replaces the switched-off skills; what sessions reported about each skill stays. */
  save(disabled: readonly string[]): void {
    write(this.file, { ...this.read(), disabled: [...new Set(disabled)].slice(0, LIST_MAX) });
  }

  /**
   * Drops what sessions reported whose instruction file has disappeared, so a
   * refresh no longer lists an uninstalled skill. A name only switched off and
   * never reported stays, so it can be switched on again.
   */
  pruneMissing(): string[] {
    const current = this.read();
    const gone = new Set<string>();
    for (const [name, known] of Object.entries(current.known)) {
      if (skillFileGone(known.location)) gone.add(name);
    }
    if (gone.size === 0) return [];
    const known = { ...current.known };
    for (const name of gone) delete known[name];
    write(this.file, {
      version: 1,
      disabled: current.disabled.filter((name) => !gone.has(name)),
      known,
      skillsOffModels: current.skillsOffModels,
    });
    return [...gone];
  }

  /** Records what a session listed; true when the file changed. */
  note(skills: readonly DshSkillInfo[]): boolean {
    const current = this.read();
    const known = { ...current.known };
    let changed = false;
    for (const skill of skills) {
      if (!isSkillName(skill.name)) continue;
      const next = {
        description: clip(skill.description, DESCRIPTION_MAX),
        source: clip(skill.source, SOURCE_MAX),
        location: skill.path ? clip(abbreviateHome(skill.path), LOCATION_MAX) : "",
      };
      const previous = known[skill.name];
      if (previous && previous.description === next.description
        && previous.source === next.source && previous.location === next.location) continue;
      known[skill.name] = next;
      changed = true;
    }
    if (changed) write(this.file, { ...current, known });
    return changed;
  }
}

/** What the connector hosting a Paseo session reads from its dsh. */
export interface DshSkillsSession {
  list(): Promise<DshSkillsState>;
}

/** What a session's dsh resolved while its process was open, for the list shown while it is closed. */
interface DshSkillsSnapshot {
  /** What dsh itself offers; a skill this plugin had switched off then counts as offered. */
  offered: DshSkillInfo[];
  injected: boolean;
  supported: boolean;
}

/** How many sessions and directories are remembered; the oldest give way to the newest. */
const REMEMBERED_SESSIONS = 200;
const REMEMBERED_DIRECTORIES = 50;

/** A remembered session against the list as it is now: a skill switched off since is no longer active. */
function snapshotState(disabled: readonly string[], snapshot: DshSkillsSnapshot): DshSkillsState {
  return {
    skills: sessionSkillViews(disabled, snapshot.offered).map((skill) => skill.enabled ? skill : { ...skill, active: false }),
    injected: snapshot.injected,
    supported: snapshot.supported,
  };
}

/**
 * One list for every dsh session, the live sessions that resolve it, and what
 * the others resolved while their processes were open: Paseo closes the
 * process of an idle session moments after opening it, so a list is mostly
 * asked for while no process is there to ask.
 */
export class DshSkillsService {
  private readonly store: DshSkillsStore;
  /** By Paseo session id. */
  private readonly sessions = new Map<string, DshSkillsSession>();
  /** Where each Paseo session runs. */
  private readonly directories = new Map<string, string>();
  /** By Paseo session id: what its dsh resolved when its process was last open. */
  private readonly snapshots = new Map<string, DshSkillsSnapshot>();
  /** By working directory: what a session there resolved, for another opened in it since. */
  private readonly byDirectory = new Map<string, DshSkillsSnapshot>();

  constructor(file?: string) {
    this.store = new DshSkillsStore(file);
  }

  /** The list file, handed to each dsh process to read. */
  get file(): string {
    return this.store.file;
  }

  /** The switched-off skills, as each bridge is told to apply them. */
  disabled(): string[] {
    return this.store.read().disabled;
  }

  /**
   * Whether a new session on `model` starts by injecting skills, as the list
   * file says: a model it names starts switched off, and every other starts
   * switched on.
   */
  injectsByDefault(model: string | undefined): boolean {
    return !modelStartsWithoutSkills(this.store.read().skillsOffModels, model);
  }

  /** Records what a session listed; true when the file changed. */
  note(skills: readonly DshSkillInfo[]): boolean {
    return this.store.note(skills);
  }

  /** Notes where a session runs, for a list asked for before its dsh has answered. */
  locate(paseoSessionId: string, directory: string | undefined): void {
    if (directory) this.directories.set(paseoSessionId, directory);
  }

  /**
   * Keeps what a session's dsh resolved, for the list shown while its process
   * is closed. What it listed is kept for the list shown with no session.
   */
  remember(
    paseoSessionId: string | undefined,
    directory: string | undefined,
    state: { skills: readonly DshSkillInfo[]; injected: boolean; supported: boolean },
  ): void {
    // A skill the list had switched off reads as kept from the model only because of that.
    const switchedOff = new Set(this.store.read().disabled);
    const snapshot: DshSkillsSnapshot = {
      offered: state.skills.map((skill) => ({ ...skill, modelInvocable: skill.modelInvocable || switchedOff.has(skill.name) })),
      injected: state.injected,
      supported: state.supported,
    };
    this.note(state.skills);
    if (directory !== undefined) {
      this.byDirectory.delete(directory);
      this.byDirectory.set(directory, snapshot);
      if (this.byDirectory.size > REMEMBERED_DIRECTORIES) this.byDirectory.delete(this.byDirectory.keys().next().value!);
    }
    if (paseoSessionId !== undefined) {
      this.snapshots.delete(paseoSessionId);
      this.snapshots.set(paseoSessionId, snapshot);
      if (this.snapshots.size > REMEMBERED_SESSIONS) this.snapshots.delete(this.snapshots.keys().next().value!);
    }
  }

  /** The connector registers each Paseo session it hosts; returns its remover. */
  host(paseoSessionId: string, session: DshSkillsSession): () => void {
    this.sessions.set(paseoSessionId, session);
    return () => {
      if (this.sessions.get(paseoSessionId) === session) this.sessions.delete(paseoSessionId);
    };
  }

  /**
   * Asks every live session for the skills it resolves now, so the list shown
   * with no session carries what their dsh has installed since. A session
   * whose process is closing or whose bridge does not answer leaves the list
   * as it was; the others' answers still count.
   */
  private async refreshLive(): Promise<void> {
    await Promise.allSettled([...this.sessions].map(async ([sessionId, session]) => {
      this.rememberLive(sessionId, await session.list());
    }));
  }

  /** Keeps a live session's answer the way the bridge's own report is kept. */
  private rememberLive(sessionId: string, state: DshSkillsState): void {
    this.remember(sessionId, this.directories.get(sessionId), {
      // The list a hosted session answers with is already the one it shows,
      // with each skill's switch applied; dsh offers more than `active` says
      // only when the plugin itself switched the skill off.
      skills: state.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        source: skill.source,
        path: skill.location || undefined,
        modelInvocable: skill.active || !skill.enabled,
        userInvocable: true,
      })),
      injected: state.injected,
      supported: state.supported,
    });
  }

  /** Drops remembered skills whose instruction file has disappeared since. */
  private pruneMissing(): void {
    const gone = new Set(this.store.pruneMissing());
    const prune = (snapshot: DshSkillsSnapshot): DshSkillsSnapshot => {
      const offered = snapshot.offered.filter((skill) => !gone.has(skill.name) && !skillFileGone(skill.path ?? ""));
      return offered.length === snapshot.offered.length ? snapshot : { ...snapshot, offered };
    };
    for (const [sessionId, snapshot] of this.snapshots) this.snapshots.set(sessionId, prune(snapshot));
    for (const [directory, snapshot] of this.byDirectory) this.byDirectory.set(directory, prune(snapshot));
  }

  /**
   * A session's skills. One whose process is closed shows what its dsh
   * resolved when it was last open, or what a session in its directory did;
   * with neither, and for the settings screen, what sessions have reported.
   * A list asked to `refresh` first asks every live session for the skills it
   * resolves now (with no session open), then drops skills whose instruction
   * file is gone, so a skill installed or uninstalled since shows without
   * reopening a session.
   */
  async list(sessionId?: string, options: { refresh?: boolean } = {}): Promise<DshSkillsListResult> {
    if (options.refresh === true) {
      if (sessionId === undefined) await this.refreshLive();
      this.pruneMissing();
    }
    const session = sessionId === undefined ? undefined : this.sessions.get(sessionId);
    if (session) {
      try {
        const state = await session.list();
        if (options.refresh === true) {
          // The bridge may have reported a skill whose file vanished before
          // dsh's watcher settled; refresh checks the files as it answers.
          this.pruneMissing();
          return { ...state, skills: state.skills.filter((skill) => !skillFileGone(skill.location)), live: true };
        }
        return { ...state, live: true };
      } catch (error) {
        // Asked as the session's process was closing: dsh takes a moment to
        // exit, and its bridge is gone before the connector withdraws. Once it
        // has, what it last resolved stands in for its answer.
        if (sessionId === undefined || this.sessions.get(sessionId) === session) throw error;
      }
    }
    const snapshot = sessionId === undefined ? undefined
      : this.snapshots.get(sessionId) ?? this.byDirectory.get(this.directories.get(sessionId) ?? "");
    if (!snapshot) return { skills: knownSkillViews(this.store.read()), injected: null, supported: true, live: false };
    return { ...snapshotState(this.store.read().disabled, snapshot), live: false };
  }

  /** Replaces the switched-off skills, then reads the list back. */
  async save(input: { sessionId?: string; disabled: readonly string[] }): Promise<DshSkillsListResult> {
    const disabled = [...new Set(input.disabled)];
    if (disabled.length > LIST_MAX) throw new Error(`停用的 skills 不能超过 ${LIST_MAX} 个`);
    for (const name of disabled) {
      if (!isSkillName(name)) throw new Error(`不是合法的 skill 名称：${name}`);
    }
    this.store.save(disabled);
    return this.list(input.sessionId);
  }
}
