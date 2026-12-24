import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { PluginHookRequests } from "@getpaseo/plugin/server";
import { dataDirectory } from "./store.ts";

/**
 * Flag-level Claude Code settings for a session on one of our models.
 *
 * Paseo starts Claude Code with the person's settings files loaded, and an
 * `env` entry there outranks the process environment the session's bridge
 * address and capability arrive in: a `~/.claude/settings.json` that points
 * ANTHROPIC_BASE_URL at another gateway takes the whole session with it. Only
 * a `--settings` value outranks those files, so the agent.create hook names a
 * file of ours in `extraArgs.settings`, and each open rewrites that file with
 * the session's env over the person's own settings, which are kept. The file
 * is 0600 and is where the capability sits at rest; the agent's metadata only
 * names it.
 */

type CreateRequest = PluginHookRequests["agent.create.before"];

/** The agent metadata key naming a session's settings file. */
export const SETTINGS_METADATA_KEY = "claudeModels";

/** Our settings file for an agent, and the `--settings` value it replaced. */
export type SettingsLink = { file: string; source?: string };

const FILE_NAME_PATTERN = /^[a-f0-9]{32}\.json$/;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A `--settings` path as Claude Code reads it: `~` is the home directory. */
function expandTilde(value: string): string {
  return value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
}

export type SessionSettings = ReturnType<typeof createSessionSettings>;

export function createSessionSettings(options: { root?: string } = {}) {
  const directory = join(options.root ?? dataDirectory(), "session-settings");
  // The files of the sessions this instance opened. A later instance finds
  // them from the agent's metadata instead.
  const opened = new Map<string, string>();

  /** The settings file an agent's metadata names, or null when it names none of ours. */
  function linkOf(metadata: unknown): SettingsLink | null {
    const link = record(record(metadata)[SETTINGS_METADATA_KEY]);
    // Only a file of ours: metadata is agent data, which another plugin or a
    // hand edit can point anywhere.
    if (typeof link.file !== "string" || !FILE_NAME_PATTERN.test(link.file)) return null;
    return {
      file: join(directory, link.file),
      ...(typeof link.source === "string" && link.source ? { source: link.source } : {}),
    };
  }

  /** Whether a `--settings` value names a file of ours rather than the person's. */
  function own(value: string, cwd: string): boolean {
    const trimmed = value.trim();
    if (trimmed.startsWith("{")) return false;
    const rel = relative(directory, resolve(cwd, expandTilde(trimmed)));
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  }

  /**
   * The agent.create hook's change for an agent on one of our models: its
   * settings file in `extraArgs.settings`, and in the metadata that finds the
   * file again at every later open. A `--settings` the person configured is
   * kept as the base each open merges over.
   */
  function attach(config: CreateRequest["config"], metadata?: CreateRequest["metadata"]): Pick<CreateRequest, "config" | "metadata"> {
    const link = linkOf(metadata);
    const extraArgs = { ...record(config.providerOptions?.extraArgs) };
    const current = typeof extraArgs.settings === "string" ? extraArgs.settings : undefined;
    const source = link?.source ?? (current && !own(current, config.cwd) ? current : undefined);
    const file = link?.file ?? join(directory, `${randomBytes(16).toString("hex")}.json`);
    return {
      config: { ...config, providerOptions: { ...config.providerOptions, extraArgs: { ...extraArgs, settings: file } } },
      metadata: { ...metadata, [SETTINGS_METADATA_KEY]: { file: basename(file), ...(source ? { source } : {}) } },
    };
  }

  /**
   * The person's `--settings` value as settings: inline JSON, or a file read
   * the way `claude --settings` reads it, against the session's cwd.
   */
  async function base(link: SettingsLink, cwd: string): Promise<Record<string, unknown>> {
    if (!link.source) return {};
    const text = link.source.trim();
    let raw = text;
    if (!text.startsWith("{")) {
      const path = resolve(cwd, expandTilde(text));
      try {
        raw = await readFile(path, "utf8");
      } catch (error) {
        throw new Error(`无法读取 Claude 设置文件 ${path}（${error instanceof Error ? error.message : String(error)}）`);
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`--settings 的值不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--settings 的值必须是 JSON 对象");
    return parsed as Record<string, unknown>;
  }

  async function store(link: SettingsLink, overlay: Record<string, string>, cwd: string): Promise<void> {
    const settings = await base(link, cwd);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${link.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ ...settings, env: { ...record(settings.env), ...overlay } })}\n`, { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, link.file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * The settings file for one launch of a session: the person's settings with
   * `overlay` over their env. Claude Code reads the file as it starts, so one
   * that cannot be written fails the open rather than the first request.
   */
  async function write(agentId: string, link: SettingsLink, overlay: Record<string, string>, cwd: string): Promise<void> {
    await store(link, overlay, cwd);
    opened.set(agentId, link.file);
  }

  /**
   * A closed or archived agent is off the bridge: its file goes back to the
   * person's own settings, so the capability leaves the disk at once while the
   * path Claude Code was started with keeps resolving. Best effort, since an
   * agent that is closing must not fail over a file.
   */
  async function release(agentId: string, cwd: string, metadata?: unknown): Promise<void> {
    const written = opened.get(agentId);
    const link = linkOf(metadata) ?? (written ? { file: written } : null);
    opened.delete(agentId);
    if (!link) return;
    try {
      // Nothing of ours was ever written, as for a session that only replayed history.
      await readFile(link.file, "utf8");
      await store(link, {}, cwd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      console.warn(`[claude-models] 会话 ${agentId} 的设置文件未能复原`, error);
    }
  }

  return { directory, linkOf, attach, write, release };
}
