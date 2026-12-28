import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Account failover for Zhipu coding plans.
 *
 * The plans a user connects as personal providers are interchangeable: the
 * same models behind different API keys, each with its own 5-hour and weekly
 * allowance. When one plan runs out, a session can continue on another by
 * selecting the same model under that provider. This module holds the
 * decisions — which providers form a pool, when an error means a spent
 * allowance, which account to move to, which models get an automatic entry
 * that leaves the account to the plugin — without touching a session; the
 * provider applies them.
 */

/**
 * Sent to resume a turn that ran out of allowance on another account. ZCode
 * names a turn's input in its `turn.started`, which is how the turn that
 * resumes another one is recognized.
 */
export const FAILOVER_RESUME_TEXT =
  "（当前账号的额度已用完，已切换到同套餐的其它账号）请接着完成刚才没有做完的部分，已经完成的不要重复。";

const QUOTA_PATH = "/api/monitor/usage/quota/limit";

/** How long an account stays out of the pool when nothing says when its allowance returns. */
export const UNKNOWN_RESET_COOLDOWN_MS = 15 * 60_000;

/** One personal provider backed by a Zhipu coding-plan API key. */
export interface FailoverAccount {
  providerId: string;
  providerName: string;
  apiKey: string;
  /** Upstream the key is valid for. Accounts only stand in for each other within one upstream. */
  origin: string;
}

/** One allowance window of an account, as its quota endpoint reports it. */
export interface QuotaWindow {
  /** 0–100; the endpoint's own figure, else used over total. */
  usedPct: number;
  resetsAt?: Date;
}

export interface AccountQuota {
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
}

/** What a provider failure says about a spent allowance. */
export interface QuotaExhaustion {
  resetAt?: Date;
}

interface ActiveCooldown {
  since: number;
  until: number;
  reason: string;
}

interface ProviderRule {
  providerId?: unknown;
  templateId?: unknown;
  providerName?: unknown;
  config?: {
    access?: { type?: unknown; apiKey?: unknown };
    api?: { baseUrl?: unknown };
  };
}

function originOf(baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return undefined;
  try {
    return new URL(baseUrl.trim()).origin;
  } catch {
    return undefined;
  }
}

/**
 * Every API-key coding plan configured as a personal provider in the ZCode
 * desktop app. Providers of one template that name no base URL share the
 * template's default upstream, so they take the origin the others of that
 * template name most often; a provider pointing elsewhere (a local gateway,
 * say) is left in a pool of its own.
 */
export function readFailoverAccounts(v2Dir: string = join(homedir(), ".zcode", "v2")): FailoverAccount[] {
  let rules: ProviderRule[];
  try {
    const cfg = JSON.parse(readFileSync(join(v2Dir, "provider_config.json"), "utf8")) as {
      config?: { providerConfigRules?: { providerRules?: ProviderRule[] } };
    };
    rules = cfg.config?.providerConfigRules?.providerRules ?? [];
  } catch {
    return [];
  }
  const drafts: Array<Omit<FailoverAccount, "origin"> & { template: string; explicitOrigin?: string }> = [];
  for (const rule of rules) {
    const access = rule.config?.access;
    if (access?.type !== "zhipu-coding-plan-api-key") continue;
    const providerId = typeof rule.providerId === "string" ? rule.providerId.trim() : "";
    const apiKey = typeof access.apiKey === "string" ? access.apiKey.trim() : "";
    if (!providerId || !apiKey) continue;
    drafts.push({
      providerId,
      providerName: (typeof rule.providerName === "string" && rule.providerName.trim()) || providerId,
      apiKey,
      template: typeof rule.templateId === "string" ? rule.templateId : "",
      explicitOrigin: originOf(rule.config?.api?.baseUrl),
    });
  }
  const named = new Map<string, Map<string, number>>();
  for (const draft of drafts) {
    if (!draft.explicitOrigin) continue;
    const origins = named.get(draft.template) ?? new Map<string, number>();
    origins.set(draft.explicitOrigin, (origins.get(draft.explicitOrigin) ?? 0) + 1);
    named.set(draft.template, origins);
  }
  const defaultOrigin = (template: string): string => {
    let best: string | undefined;
    let count = 0;
    for (const [origin, hits] of named.get(template) ?? []) {
      if (hits > count) {
        best = origin;
        count = hits;
      }
    }
    return best ?? `default:${template}`;
  };
  return drafts.map(({ template, explicitOrigin, ...account }) => ({
    ...account,
    origin: explicitOrigin ?? defaultOrigin(template),
  }));
}

/** A wall-clock time in a zone this many minutes from UTC. Zhipu states times of day in Beijing time unless the text carries a zone of its own. */
function zonedTime(year: number, month: number, day: number, hour: number, minute: number, second: number, offsetMinutes: number): Date {
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000);
}

/** Minutes from UTC of a zone as ISO 8601 writes it: `Z`, `+08:00` or `-0500`. */
function zoneOffsetMinutes(zone: string): number {
  if (zone === "Z") return 0;
  const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2));
  return zone.startsWith("-") ? -minutes : minutes;
}

function plausiblyFuture(date: Date, now: Date): boolean {
  return !Number.isNaN(date.getTime()) && date.getTime() > now.getTime();
}

/** Zhipu reports a failed request's business code in brackets, as in `[1310][Weekly/Monthly Limit Exhausted…]`. */
function businessCodes(text: string): Set<string> {
  return new Set([...text.matchAll(/\[(\d{3,4})\]/g)].map((match) => match[1]));
}

/** Limits ZCode retries on the same account: concurrency and overload, not a spent allowance. */
const TRANSIENT_CODES = new Set(["1302", "1305", "1312", "3002", "1234"]);

/** The codes Zhipu answers when a plan's usage window is spent. */
const WINDOW_CODES = new Set(["1308", "1310", "1313"]);

/**
 * Whether a failure means the account's allowance is spent, and when it
 * returns. Anything ZCode would retry (a concurrency limit, an overloaded
 * engine) is not: switching accounts would only move the wait.
 */
export function parseQuotaExhaustion(message: string, now: Date = new Date()): QuotaExhaustion | undefined {
  const text = message.trim();
  if (!text) return undefined;
  const codes = businessCodes(text);
  // A retryable code names the failure even when the text also mentions a limit.
  if ([...codes].some((code) => TRANSIENT_CODES.has(code))) return undefined;
  const saidSpent = /limit(?:ed)?\s+(?:is\s+)?exhaust|exhausted|quota|额度|配额|insufficient\s*(?:quota|balance|credit)|usage\s*limit/i.test(text)
    || /reason=rate_limited[^\n]*retryable=false/i.test(text);
  const windowCode = [...codes].some((code) => WINDOW_CODES.has(code))
    || /\b(?:code|status)\D{0,3}(?:1308|1310|1313)\b/i.test(text);
  if (!saidSpent && !windowCode) return undefined;

  // The longest a coding plan's window makes an account wait is a week.
  const longestWaitMs = 8 * 24 * 60 * 60_000;
  let resetAt: Date | undefined;
  for (const match of text.matchAll(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g)) {
    // Only a date the message calls the reset time counts; a request id can
    // look like one too. The words that say so come before or after it.
    const after = match.index + match[0].length;
    const around = text.slice(Math.max(0, match.index - 48), match.index) + " " + text.slice(after, after + 48);
    if (!/reset|重置|恢复|再试|重试|retry|again|after/i.test(around)) continue;
    const [year, month, day, hour, minute, second = 0] = match.slice(1, 7).map(Number);
    const candidate = zonedTime(year, month, day, hour, minute, second, match[7] ? zoneOffsetMinutes(match[7]) : 8 * 60);
    if (plausiblyFuture(candidate, now) && candidate.getTime() - now.getTime() <= longestWaitMs) resetAt = candidate;
    break;
  }
  return { ...(resetAt ? { resetAt } : {}) };
}

function finite(value: unknown): number | undefined {
  const number = typeof value === "number" ? value
    : typeof value === "string" && value.trim() ? Number(value)
    : NaN;
  return Number.isFinite(number) ? number : undefined;
}

function resetDate(value: unknown): Date | undefined {
  const raw = finite(value);
  if (raw === undefined || raw <= 0) return undefined;
  // The endpoint reports milliseconds; a pre-2001 count could only be seconds.
  const date = new Date(raw < 1e12 ? raw * 1000 : raw);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function windowOf(limit: Record<string, unknown>): QuotaWindow | undefined {
  const used = finite(limit.currentValue) ?? finite(limit.used);
  const total = finite(limit.usage) ?? finite(limit.total);
  const reported = finite(limit.percentage);
  const computed = used !== undefined && total ? (used / total) * 100 : undefined;
  // Totals that say the window is used up say so over any reported share.
  if (used !== undefined && total !== undefined && total > 0 && used >= total) {
    const resetsAt = resetDate(limit.nextResetTime);
    return { usedPct: 100, ...(resetsAt ? { resetsAt } : {}) };
  }
  // A reported share of at most one is nearly nothing used, unless the totals say otherwise.
  const usedPct = reported === undefined ? computed
    : reported <= 1 && computed !== undefined && computed > 2 ? computed
    : reported;
  if (usedPct === undefined) return undefined;
  const resetsAt = resetDate(limit.nextResetTime);
  return { usedPct, ...(resetsAt ? { resetsAt } : {}) };
}

/**
 * The 5-hour and weekly windows of one quota endpoint reply. Windows are
 * told apart the way the usage source does: a coding plan's token or credit
 * limit with unit 3 (hours × number) or unit 6 (weeks).
 */
export function parseQuotaPayload(payload: unknown): AccountQuota | undefined {
  const limits = (payload as { data?: { limits?: unknown } } | null)?.data?.limits;
  if (!Array.isArray(limits)) return undefined;
  const windows = limits.filter((limit): limit is Record<string, unknown> =>
    !!limit && typeof limit === "object" && !Array.isArray(limit)
    && (limit.type === "TOKENS_LIMIT" || limit.type === "CREDIT_LIMIT"));
  const fiveHour = windows.find((limit) => finite(limit.unit) === 3);
  const weekly = windows.find((limit) => finite(limit.unit) === 6);
  const quota: AccountQuota = {};
  const fiveHourWindow = fiveHour && windowOf(fiveHour);
  if (fiveHourWindow) quota.fiveHour = fiveHourWindow;
  const weeklyWindow = weekly && windowOf(weekly);
  if (weeklyWindow) quota.weekly = weeklyWindow;
  return fiveHourWindow || weeklyWindow ? quota : undefined;
}

/** The window that has nothing left, when one has. */
export function exhaustedWindow(quota: AccountQuota | undefined): QuotaWindow | undefined {
  if (!quota) return undefined;
  return [quota.fiveHour, quota.weekly].find((window): window is QuotaWindow => !!window && window.usedPct >= 100);
}

/** The smaller share an account has left of either window, in percent; unknown when neither was read. */
export function quotaHeadroom(quota: AccountQuota | undefined): number | undefined {
  const left = [quota?.fiveHour, quota?.weekly]
    .filter((window): window is QuotaWindow => !!window)
    .map((window) => 100 - window.usedPct);
  return left.length ? Math.min(...left) : undefined;
}

/**
 * Read every account's allowance from its own quota endpoint. An account
 * whose reply cannot be read is absent from the result: the ranking then
 * knows nothing about it rather than something wrong.
 */
export async function fetchAccountQuotas(
  accounts: readonly Pick<FailoverAccount, "providerId" | "apiKey" | "origin">[],
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<Map<string, AccountQuota | undefined>> {
  const request = options.fetch ?? fetch;
  const quotas = new Map<string, AccountQuota | undefined>();
  await Promise.all(accounts.map(async (account) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000);
    try {
      const response = await request(account.origin + QUOTA_PATH, {
        headers: { Authorization: "Bearer " + account.apiKey },
        signal: controller.signal,
      });
      quotas.set(account.providerId, response.ok ? parseQuotaPayload(await response.json()) : undefined);
    } catch {
      quotas.set(account.providerId, undefined);
    } finally {
      clearTimeout(timer);
    }
  }));
  return quotas;
}

/** Accounts that ran out of allowance, and until when they are left alone. */
export class FailoverCooldowns {
  private readonly entries = new Map<string, ActiveCooldown>();

  /** Leaves an account out of the pool until `until`; a longer wait already recorded is kept. */
  mark(providerId: string, until: Date, reason: string, now: Date = new Date()): void {
    const time = until.getTime();
    if (!Number.isFinite(time) || time <= now.getTime()) return;
    const current = this.entries.get(providerId);
    if (current && current.until >= time) return;
    this.entries.set(providerId, { since: current?.since ?? now.getTime(), until: time, reason });
  }

  active(providerId: string, now: Date = new Date()): { since: Date; until: Date; reason: string } | undefined {
    const entry = this.entries.get(providerId);
    if (!entry) return undefined;
    if (entry.until <= now.getTime()) {
      this.entries.delete(providerId);
      return undefined;
    }
    return { since: new Date(entry.since), until: new Date(entry.until), reason: entry.reason };
  }
}

export interface RankCandidatesInput {
  accounts: readonly FailoverAccount[];
  /** The provider being left, if any: it is left out of the ranking. */
  from?: string;
  /** Upstream of that provider; when given, accounts of another upstream are skipped. */
  origin?: string;
  /** Whether the session's model can be selected under a provider. */
  offers: (providerId: string) => boolean;
  cooldown: (providerId: string) => { until: Date } | undefined;
  /** Each account's allowance as its quota endpoint reports it; an account missing here has none read. */
  quotas?: Map<string, AccountQuota | undefined>;
  /** Sessions already moved to a provider in this round, to spread them out. */
  assigned?: Map<string, number>;
  /** Providers a session already ran out of allowance on. */
  exclude?: Iterable<string>;
  now?: Date;
}

/** An account a session can continue on, with the smaller share it has left of either window. */
export interface FailoverCandidate {
  account: FailoverAccount;
  headroom: number | undefined;
}

/**
 * Hours until an account's weekly allowance returns, when its quota endpoint
 * says so and that time has not passed. What is left of the week is lost at
 * that moment and a new one comes a week later; the 5-hour window, whatever
 * is left of it, is back within hours of closing.
 */
function weeklyHoursLeft(quota: AccountQuota | undefined, now: Date): number | undefined {
  const resetsAt = quota?.weekly?.resetsAt;
  if (!resetsAt) return undefined;
  const hours = (resetsAt.getTime() - now.getTime()) / 3_600_000;
  return Number.isFinite(hours) && hours > 0 ? hours : undefined;
}

/**
 * Where a session can continue, best first: the account whose weekly
 * allowance returns soonest, whatever each has left. What is left of that
 * account is lost at its reset, while one whose week lasts longer keeps its
 * allowance for later, so the soonest is the one to spend now and the least
 * goes to waste. Sessions moved in one round spread over them: an account's
 * wait counts once more for each session already sent there, and the stable
 * order settles equal waits. An account whose weekly reset time is not known
 * — none was read, or it has passed — comes after those, the one with the
 * most left of its tighter window first, an unread allowance as half spent.
 * An account whose allowance is spent is left out.
 */
export function rankFailoverCandidates(input: RankCandidatesInput): FailoverCandidate[] {
  const now = input.now ?? new Date();
  const excluded = new Set([...(input.from !== undefined ? [input.from] : []), ...(input.exclude ?? [])]);
  const assigned = input.assigned ?? new Map();
  const candidates: Array<FailoverCandidate & { score: number; wait?: number }> = [];
  for (const account of input.accounts) {
    if (excluded.has(account.providerId) || input.origin !== undefined && account.origin !== input.origin) continue;
    if (input.cooldown(account.providerId) || !input.offers(account.providerId)) continue;
    const quota = input.quotas?.get(account.providerId);
    if (exhaustedWindow(quota)) continue;
    const headroom = quotaHeadroom(quota);
    const sessions = 1 + (assigned.get(account.providerId) ?? 0);
    const hoursLeft = weeklyHoursLeft(quota, now);
    candidates.push({
      account,
      headroom,
      score: (headroom ?? 50) / sessions,
      ...(hoursLeft !== undefined ? { wait: hoursLeft * sessions } : {}),
    });
  }
  return candidates
    .sort((a, b) => {
      if (a.wait !== undefined && b.wait !== undefined) return a.wait - b.wait;
      if (a.wait === b.wait) return b.score - a.score;
      return a.wait === undefined ? 1 : -1;
    })
    .map(({ account, headroom }) => ({ account, headroom }));
}

/** Accounts that stand in for one another, each group sharing one upstream; groups that could not fail over are left out. */
export function groupFailoverPools(accounts: readonly FailoverAccount[]): FailoverAccount[][] {
  const groups = new Map<string, FailoverAccount[]>();
  for (const account of accounts) {
    const group = groups.get(account.origin) ?? [];
    group.push(account);
    groups.set(account.origin, group);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

/**
 * The provider the automatic models are listed under. `auto::GLM-5.4` is
 * GLM-5.4 on whichever account's weekly allowance returns soonest, the one
 * to spend now: the model to pick when it does not matter which account runs
 * the session.
 */
export const AUTO_PROVIDER_ID = "auto";

/**
 * The accounts behind each automatic model: for every model that two or
 * more accounts of one pool offer, those accounts in the order the catalog
 * lists them — of the fullest pool offering it, when more than one does.
 * A model one account offers alone has none, and so has one that accounts
 * of separate pools offer one at a time: accounts stand in for each other
 * within an upstream only, so there is nothing to choose between.
 */
export function automaticAccounts(
  pools: readonly (readonly FailoverAccount[])[],
  listed: readonly { providerId: string; modelId: string }[],
): Map<string, FailoverAccount[]> {
  const backing = new Map<string, { size: number; accounts: FailoverAccount[] }>();
  for (const pool of pools) {
    if (pool.length < 2) continue;
    const offered = new Map<string, FailoverAccount[]>();
    for (const { providerId, modelId } of listed) {
      const account = pool.find((candidate) => candidate.providerId === providerId);
      if (!account) continue;
      const accounts = offered.get(modelId) ?? [];
      if (!accounts.includes(account)) accounts.push(account);
      offered.set(modelId, accounts);
    }
    for (const [modelName, accounts] of offered) {
      if (accounts.length < 2) continue;
      // The fullest pool offering the model backs its automatic entry: the most to choose from.
      if ((backing.get(modelName)?.size ?? 0) < pool.length) backing.set(modelName, { size: pool.length, accounts });
    }
  }
  return new Map([...backing].map(([modelName, { accounts }]) => [modelName, accounts]));
}

/** When an allowance returns, in local time: `13:50`, `明天 10:56`, or `12-14 10:56`. */
export function describeResetTime(until: Date, now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(until.getHours())}:${pad(until.getMinutes())}`;
  const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((dayStart(until) - dayStart(now)) / 86_400_000);
  if (days === 0) return time;
  if (days === 1) return `明天 ${time}`;
  return `${until.getMonth() + 1}-${until.getDate()} ${time}`;
}
