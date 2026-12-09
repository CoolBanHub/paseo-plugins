import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AcpVendorUpdate } from "@getpaseo/plugin/server/acp";
import type { DshSkillView } from "../shared/dsh-skills";
import { writeFileAtomic } from "./atomic-file.ts";

/**
 * Which skills are switched off for dsh, and what each one is. dsh's ACP
 * interface has no per-session skill selection, so the list is this plugin's
 * own and every dsh session applies it: each bridge reads the file, and a
 * session's Skills list is only what that list says against what the session's
 * dsh resolves now.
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

type SkillsFile = { version: 1; disabled: string[]; known: Record<string, DshKnownSkill> };

/** dsh's own skill-name grammar, so a name the list stores is one dsh can resolve. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 128;
const LIST_MAX = 2000;
const DESCRIPTION_MAX = 1000;
const SOURCE_MAX = 64;
const LOCATION_MAX = 4096;

export function isSkillName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= NAME_MAX && SKILL_NAME.test(value);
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
  return { version: 1, disabled: [...new Set(disabled)].slice(0, LIST_MAX), known };
}

function homeDirectory(): string {
  return process.env.HOME || homedir();
}

/** A path with the home directory written as `~`, the way the list shows it. */
export function abbreviateHome(path: string): string {
  const home = homeDirectory();
  return path === home || path.startsWith(home + "/") ? `~${path.slice(home.length)}` : path;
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
      return { version: 1, disabled: [], known: {} };
    }
  }

  /** Replaces the switched-off skills; what sessions reported about each skill stays. */
  save(disabled: readonly string[]): void {
    write(this.file, { ...this.read(), disabled: [...new Set(disabled)].slice(0, LIST_MAX) });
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

/** One list for every dsh session, and the live sessions that resolve it. */
export class DshSkillsService {
  private readonly store: DshSkillsStore;
  /** By Paseo session id. */
  private readonly sessions = new Map<string, DshSkillsSession>();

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

  /** Records what a session listed; true when the file changed. */
  note(skills: readonly DshSkillInfo[]): boolean {
    return this.store.note(skills);
  }

  /** The connector registers each Paseo session it hosts; returns its remover. */
  host(paseoSessionId: string, session: DshSkillsSession): () => void {
    this.sessions.set(paseoSessionId, session);
    return () => {
      if (this.sessions.get(paseoSessionId) === session) this.sessions.delete(paseoSessionId);
    };
  }

  /**
   * A session's skills, or with no session open the ones sessions have
   * reported. A session the daemon no longer hosts reads like the latter: the
   * list is the same everywhere, only dsh's own resolution is missing.
   */
  async list(sessionId?: string): Promise<DshSkillsListResult> {
    const session = sessionId === undefined ? undefined : this.sessions.get(sessionId);
    if (!session) return { skills: knownSkillViews(this.store.read()), injected: null, supported: true, live: false };
    return { ...(await session.list()), live: true };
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
