import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import type { TokenUsageSettings } from "../shared/settings";
import {
  isTokenUsageProvider,
  tokenUsageItemDataSchema,
  TOKEN_USAGE_ITEM_KIND,
  TOKEN_USAGE_ITEM_VERSION,
  usageItemId,
  type TokenUsageProvider,
  type UsageRecord,
} from "../shared/usage.ts";
import { buildLaunchWrap, checkTap, platformSupported } from "./launch-wrap.ts";
import {
  launcherPath,
  resolvePluginSourceRoot,
  tapFilesPresent,
  tapPath,
  tokenUsageDataDirectory,
  usageSocketPath,
} from "./paths.ts";
import { readUsageSwitches, writeUsageSwitches, type UsageSwitches } from "./settings-store.ts";
import { startUsageReceiver, type UsageReceiver } from "./usage-receiver.ts";

/**
 * Token usage rows for the sessions of Paseo's built-in Claude Code and Codex
 * providers.
 *
 * Those providers are Paseo's own, so nothing of theirs can be changed here.
 * What Paseo does offer is to start a provider behind a plugin's launch wrap,
 * and to let a plugin append rows to any agent's timeline. So a session opens
 * with a tap between Paseo and the provider's command, the tap reads each
 * model request's counts off the output it passes along, and each of those
 * becomes one row in the session's timeline.
 *
 * Nothing of this may get in a session's way. A tap is only put in front of a
 * session when Paseo says the provider may be wrapped, when the tap has
 * already passed a run on this machine, and when no other plugin has wrapped
 * the session; a tap that cannot reach the plugin passes the streams along
 * and reports nothing.
 */

/** How long Paseo's answer on wrapping a provider is kept before it is asked again. */
const WRAP_SUPPORT_TTL_MS = 30_000;

/** Rows one plugin process writes per minute across every session. A real session writes a few. */
const MAX_ROWS_PER_MINUTE = 300;

/** What the session-open hook is asked about a session. */
export interface SessionOpenView {
  provider: string;
  agentId: string;
  cwd: string;
  purpose: string;
  background: boolean;
  /** The wrap an earlier plugin's hook selected, if any. */
  wrap?: unknown;
}

export interface TokenUsageOptions {
  platform?: NodeJS.Platform;
  /** The Node the tap runs with; the daemon's own executable by default. */
  nodePath?: string;
  /** This plugin's source directory; read from the daemon's config by default. */
  pluginRoot?: string;
  dataDirectory?: string;
  log?: (message: string) => void;
  now?: () => number;
}

/**
 * Whether Paseo lets a plugin wrap this provider's launch, read off its
 * provider snapshot. `undefined` when Paseo gave no answer to go by: that is
 * no promise, and the next session asks again.
 */
export async function providerAllowsLaunchWrap(
  paseo: unknown,
  provider: string,
  cwd?: string,
): Promise<boolean | undefined> {
  try {
    const snapshot = await (
      paseo as {
        providers?: { snapshot?: (options?: { cwd?: string }) => Promise<unknown> };
      } | null
    )?.providers?.snapshot?.(cwd ? { cwd } : {});
    const entries = (snapshot as { entries?: unknown } | null | undefined)?.entries;
    if (!Array.isArray(entries)) return undefined;
    const entry = entries.find(
      (candidate) => (candidate as { provider?: unknown } | null)?.provider === provider,
    ) as { launchWrap?: unknown } | undefined;
    return entry?.launchWrap === true;
  } catch {
    return undefined;
  }
}

/** A timeline's `append` for one agent, bound to its handle. */
export type TimelineAppend = (item: unknown) => Promise<unknown>;

/** How Paseo's API lets a plugin append to an agent's timeline, if this Paseo has it. */
export function timelineAppender(paseo: unknown, agentId: string): TimelineAppend | undefined {
  const agents = (paseo as { agents?: { ref?: unknown } } | null | undefined)?.agents;
  const ref = agents?.ref;
  if (typeof ref !== "function") return undefined;
  let handle: unknown;
  try {
    handle = (ref as (agent: string) => unknown).call(agents, agentId);
  } catch {
    return undefined;
  }
  const timeline = (handle as { timeline?: { append?: unknown } } | null | undefined)?.timeline;
  const append = timeline?.append;
  if (typeof append !== "function") return undefined;
  return (item: unknown) => Promise.resolve(
    (append as (this: unknown, item: unknown) => unknown).call(timeline, item),
  ) as Promise<unknown>;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class TokenUsage {
  /** Set in the constructor rather than declared on a parameter: Node runs this file with its types stripped as they are. */
  private readonly options: TokenUsageOptions;
  private receiver?: UsageReceiver;
  /** Paseo's API, as a hook was handed it; rows are written through it. */
  private paseo?: unknown;
  private unavailable: string | null = null;
  /** Whether Paseo said a provider here may not be wrapped. */
  private hostRefused = false;
  private switches: UsageSwitches;
  private wrapSupport = new Map<TokenUsageProvider, { allowed: boolean; askedAt: number }>();
  private rowsAt: number[] = [];
  private lastLog: { message: string; at: number } | null = null;
  /** When a dropped record was last said, if one was. */
  private droppedAt: number | null = null;
  private launch: { pluginRoot: string; nodePath: string; launcher: string; tap: string; socketPath: string } | null = null;
  /** The run of the checks that is on, if one is. */
  private starting: Promise<void> | null = null;
  /** Set by `stop`: a run of the checks that is on starts nothing after it. */
  private stopped = false;

  constructor(options: TokenUsageOptions = {}) {
    this.options = options;
    this.switches = readUsageSwitches(options.dataDirectory);
  }

  /** Whether taps can report right now. */
  get listening(): boolean {
    return this.receiver?.listening === true;
  }

  /**
   * Checks that the tap runs here and starts listening for its reports. Asked
   * again once what the checks depend on has changed; a run that is on is
   * joined, not repeated. It does not reject: what goes wrong is said on the page.
   */
  start(): Promise<void> {
    if (this.starting) return this.starting;
    this.stopped = false;
    this.starting = this.checkAndListen()
      .catch((error) => {
        this.unavailable = `用量统计没有启动：${describe(error)}`;
        this.say(`Token 用量没有启动，${this.unavailable}`);
      })
      .finally(() => {
        this.starting = null;
      });
    return this.starting;
  }

  /** Stops listening: no session is put behind the tap from now on. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.close();
  }

  private async close(): Promise<void> {
    const receiver = this.receiver;
    this.receiver = undefined;
    this.launch = null;
    await receiver?.close();
  }

  private async checkAndListen(again = 1): Promise<void> {
    this.unavailable = null;
    await this.close();
    if (!platformSupported(this.options.platform)) {
      this.unavailable = "Token 用量只在 macOS 和 Linux 上统计";
      return;
    }
    const pluginRoot = this.options.pluginRoot ?? resolvePluginSourceRoot();
    if (!pluginRoot) {
      this.unavailable = "找不到插件目录：Paseo 配置里没有 token-usage 的安装目录";
      return;
    }
    // `paseo plugin update` starts this process from the new installation
    // and rewrites plugins.token-usage.path only once it is up, then deletes
    // the previous one: the root read above can be the old one, gone before
    // a check through it is done. So wherever this run ends up, start over
    // once from where the config points now if it moved meanwhile.
    const startOver = (): Promise<void> | undefined => {
      if (again === 0 || this.options.pluginRoot) return undefined;
      const now = resolvePluginSourceRoot();
      return now !== undefined && now !== pluginRoot ? this.checkAndListen(again - 1) : undefined;
    };
    if (!tapFilesPresent(pluginRoot)) {
      const over = startOver();
      if (over) return over;
      this.unavailable = "插件目录里缺少计数程序（server/tap/）";
      return;
    }
    const nodePath = this.options.nodePath ?? process.execPath;
    const check = await checkTap({ nodePath, launcher: launcherPath(pluginRoot), tap: tapPath(pluginRoot) });
    // Stopped while the check ran, the plugin going away: nothing is started after it.
    if (this.stopped) return;
    if (!check.ok) {
      const over = startOver();
      if (over) return over;
      this.unavailable = `计数进程在这台机器上跑不起来：${check.error}`;
      this.say(`Token 用量没有启动，${this.unavailable}`);
      return;
    }
    try {
      const socketPath = usageSocketPath(this.options.dataDirectory ?? tokenUsageDataDirectory());
      const receiver = await startUsageReceiver({
        socketPath,
        onRecord: (record) => this.onRecord(record),
        onError: (error) => this.say(`处理用量记录出错：${describe(error)}`),
      });
      if (this.stopped) {
        await receiver.close();
        return;
      }
      this.receiver = receiver;
      this.launch = { pluginRoot, nodePath, launcher: launcherPath(pluginRoot), tap: tapPath(pluginRoot), socketPath };
      const over = startOver();
      if (over) return over;
    } catch (error) {
      this.unavailable = `用量统计没有启动：${describe(error)}`;
      this.say(`Token 用量没有启动，${this.unavailable}`);
    }
  }

  /** Keeps the API a hook was handed: rows are written through the latest one. */
  rememberPaseo(paseo: unknown): void {
    if (paseo) this.paseo = paseo;
  }

  /**
   * The wrap to start a session's provider behind, or none when this session
   * is not accounted.
   */
  async sessionWrap(request: SessionOpenView, paseo: unknown): Promise<PluginLaunchWrap | undefined> {
    if (this.unavailable || !this.launch || !this.listening) return undefined;
    // The installation the launcher was read from can still be deleted under
    // this process (see checkAndListen): a wrap naming it would keep the
    // session from starting at all, so the checks run again from wherever the
    // config points now, and this one session goes without a tap.
    if (!tapFilesPresent(this.launch.pluginRoot)) {
      void this.start();
      return undefined;
    }
    const provider = request.provider;
    if (!isTokenUsageProvider(provider)) return undefined;
    // A history open spends nothing, and a helper's rows are read by no one.
    if (request.purpose !== "interactive" || request.background) return undefined;
    // Paseo takes one wrap per session: an earlier plugin's hook chose it, and this one steps aside.
    if (request.wrap !== undefined && request.wrap !== null) return undefined;
    if (!this.switches[provider]) return undefined;
    if (!(await this.hostAllowsWrap(paseo, provider, request.cwd))) return undefined;
    return buildLaunchWrap({ ...this.launch, provider, agentId: request.agentId });
  }

  settings(): TokenUsageSettings {
    if (this.unavailable) return { ...this.switches, unavailable: this.unavailable };
    // Said once every provider asked so far was left alone for this reason.
    const refused = this.hostRefused && [...this.wrapSupport.values()].every((answer) => !answer.allowed);
    return {
      ...this.switches,
      unavailable: refused ? "当前 Paseo 不支持在 Claude / Codex 启动时挂载计数进程，升级后才会统计" : null,
    };
  }

  async saveSwitches(input: { claude: boolean; codex: boolean }): Promise<TokenUsageSettings> {
    const switches: UsageSwitches = { claude: input.claude === true, codex: input.codex === true };
    await writeUsageSwitches(switches, this.options.dataDirectory);
    this.switches = switches;
    return this.settings();
  }

  private async hostAllowsWrap(paseo: unknown, provider: TokenUsageProvider, cwd: string | undefined): Promise<boolean> {
    const now = (this.options.now ?? Date.now)();
    const kept = this.wrapSupport.get(provider);
    if (kept && now - kept.askedAt < WRAP_SUPPORT_TTL_MS) return kept.allowed;
    const answer = await providerAllowsLaunchWrap(paseo, provider, cwd);
    // With no answer the session is left as it is, and nothing is kept: the next session asks again.
    if (answer === undefined) return false;
    if (!answer) this.hostRefused = true;
    this.wrapSupport.set(provider, { allowed: answer, askedAt: now });
    return answer;
  }

  private allowRow(): boolean {
    const now = (this.options.now ?? Date.now)();
    this.rowsAt = this.rowsAt.filter((at) => now - at < 60_000);
    if (this.rowsAt.length >= MAX_ROWS_PER_MINUTE) return false;
    this.rowsAt.push(now);
    return true;
  }

  private async onRecord(record: UsageRecord): Promise<void> {
    // Switched off since the session opened: the session runs on, its rows stop.
    if (!this.switches[record.provider]) return;
    // After a reload no hook has been run yet, so there is nothing to write through.
    const append = this.paseo === undefined ? undefined : timelineAppender(this.paseo, record.agentId);
    if (this.paseo === undefined) {
      this.sayDrop(`Token 用量记不下来（${record.agentId}）：插件重载后还没有会话跑过钩子，拿不到写入接口`);
      return;
    }
    if (!append) {
      this.sayDrop(`Token 用量记不下来（${record.agentId}）：这个 Paseo 的接口里没有写时间线的办法`);
      return;
    }
    if (!this.allowRow()) {
      this.sayDrop(`Token 用量这一分钟超过了 ${MAX_ROWS_PER_MINUTE} 行，多出的没有记`);
      return;
    }
    try {
      const data = tokenUsageItemDataSchema.parse({
        input: record.input,
        cacheRead: record.cacheRead,
        cacheWrite: record.cacheWrite,
        output: record.output,
        reasoning: record.reasoning,
        decodeMs: record.decodeMs,
        provider: record.provider,
      });
      await append({
        type: "plugin",
        id: usageItemId(record),
        kind: TOKEN_USAGE_ITEM_KIND,
        version: TOKEN_USAGE_ITEM_VERSION,
        data,
      });
    } catch (error) {
      this.say(`写入 Token 用量失败：${describe(error)}`);
    }
  }

  /** One line in the daemon's log; the same line again within a minute is left out. */
  private say(message: string): void {
    const now = (this.options.now ?? Date.now)();
    if (this.lastLog?.message === message && now - this.lastLog.at < 60_000) return;
    this.lastLog = { message, at: now };
    (this.options.log ?? ((line: string) => console.log(`[token-usage] ${line}`)))(message);
  }

  /**
   * A record that became no row, and why: said at most once a minute, whatever
   * the reason and whichever the session. A tap reports a few times a turn at
   * most, so the daemon's log says which side lost the record, and no more.
   */
  private sayDrop(message: string): void {
    const now = (this.options.now ?? Date.now)();
    if (this.droppedAt !== null && now - this.droppedAt < 60_000) return;
    this.droppedAt = now;
    this.say(message);
  }
}
