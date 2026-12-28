const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) => {
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  module._compile(compiled.outputText, filename);
};

const {
  FAILOVER_RESUME_TEXT,
  FailoverCooldowns,
  UNKNOWN_RESET_COOLDOWN_MS,
  automaticAccounts,
  describeResetTime,
  exhaustedWindow,
  fetchAccountQuotas,
  groupFailoverPools,
  parseQuotaExhaustion,
  parseQuotaPayload,
  quotaHeadroom,
  rankFailoverCandidates,
  readFailoverAccounts,
} = require("../server/zcode-failover.ts");
const { readFailoverEnabled, writeFailoverEnabled } = require("../server/failover-settings-store.ts");
const { listFailoverSettingsRpc, saveFailoverSettingsRpc } = require("../shared/failover-settings.ts");

const ZAI = "https://api.z.ai";
const ACCOUNTS = [
  { providerId: "zai-api", providerName: "binglm", apiKey: "key-binglm", origin: ZAI },
  { providerId: "zai-api-2", providerName: "lgxglm", apiKey: "key-lgxglm", origin: ZAI },
  { providerId: "zai-api-3", providerName: "ldlglm", apiKey: "key-ldlglm", origin: ZAI },
  { providerId: "zai-api-4", providerName: "ldczcode", apiKey: "key-ldczcode", origin: ZAI },
];
const RESET = new Date("2026-12-08T05:50:00Z");
/** An account's two windows by the share of each that is used. */
const used = (fiveHour, weekly, resetsAt = RESET) => ({
  fiveHour: { usedPct: fiveHour, ...(resetsAt ? { resetsAt } : {}) },
  ...(weekly !== undefined ? { weekly: { usedPct: weekly } } : {}),
});
/** When a window that closes `hours` from `now` reopens. */
const endsIn = (hours, now) => new Date(now.getTime() + hours * 3_600_000);
/** An account's two windows by the share of each that is used, its week ending at `resetsAt`. */
const usedUntil = (fiveHour, weekly, resetsAt) => ({
  fiveHour: { usedPct: fiveHour },
  weekly: { usedPct: weekly, ...(resetsAt ? { resetsAt } : {}) },
});
const byId = (accounts) => new Map(accounts.map((account) => [account.providerId, account]));
const ids = (candidates) => candidates.map((candidate) => candidate.account.providerId);

/** A ZCode v2 directory holding the given provider rules. */
function zcodeV2(t, rules) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-failover-v2-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  if (rules) {
    fs.writeFileSync(path.join(directory, "provider_config.json"), JSON.stringify({
      config: { providerConfigRules: { providerRules: rules } },
    }));
  }
  return directory;
}

/** A personal provider as the desktop app stores it. */
function plan(providerId, providerName, apiKey, config = {}, templateId = "zhipu-coding-plan") {
  return {
    providerId,
    providerName,
    templateId,
    config: { access: { type: "zhipu-coding-plan-api-key", apiKey }, ...config },
  };
}

// ---- Which accounts stand in for one another ----

test("the API-key coding plans of one upstream form a pool; nothing else does", (t) => {
  const directory = zcodeV2(t, [
    plan("zai-api", "binglm", "key-binglm", { api: { baseUrl: ZAI + "/api/anthropic" } }),
    plan("zai-api-2", "lgxglm", " key-lgxglm "),
    { providerId: "account-plan", providerName: "扫码登录的套餐", templateId: "zhipu-coding-plan", config: { access: { type: "zhipu-account", entitled: true } } },
    { providerId: "generic", providerName: "普通 API Key", templateId: "openai-compatible", config: { access: { type: "api-key", apiKey: "sk-generic" } } },
    plan("no-key", "缺 Key", ""),
    plan("gateway", "本机网关", "zc_local", { api: { baseUrl: "http://127.0.0.1:8787/api/anthropic" } }),
  ]);

  const accounts = readFailoverAccounts(directory);

  assert.deepEqual(
    accounts.map(({ providerId, providerName, apiKey, origin }) => ({ providerId, providerName, apiKey, origin })),
    [
      { providerId: "zai-api", providerName: "binglm", apiKey: "key-binglm", origin: ZAI },
      // No base URL of its own: the upstream the others of its template name.
      { providerId: "zai-api-2", providerName: "lgxglm", apiKey: "key-lgxglm", origin: ZAI },
      { providerId: "gateway", providerName: "本机网关", apiKey: "zc_local", origin: "http://127.0.0.1:8787" },
    ],
    "only API-key coding plans count, and a gateway is an upstream of its own",
  );
  assert.deepEqual(
    groupFailoverPools(accounts).map((pool) => pool.map((account) => account.providerId)),
    [["zai-api", "zai-api-2"]],
    "an upstream with a single plan cannot fail over",
  );
});

test("a plan without a base URL goes by what most of its template name", (t) => {
  const directory = zcodeV2(t, [
    plan("cn-1", "国内一", "k1", { api: { baseUrl: "https://open.bigmodel.cn/api/anthropic" } }, "plan-a"),
    plan("cn-2", "国内二", "k2", { api: { baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4" } }, "plan-a"),
    plan("cn-3", "国内三", "k3", {}, "plan-a"),
    plan("other", "别的模板", "k4", {}, "plan-b"),
    plan("unnamed", "  ", "k5", {}, "plan-b"),
  ]);

  const accounts = readFailoverAccounts(directory);

  assert.deepEqual(accounts.map((account) => account.origin), [
    "https://open.bigmodel.cn",
    "https://open.bigmodel.cn",
    "https://open.bigmodel.cn",
    "default:plan-b",
    "default:plan-b",
  ]);
  assert.equal(accounts.at(-1).providerName, "unnamed", "a blank name falls back to the provider id");
  assert.deepEqual(
    groupFailoverPools(accounts).map((pool) => pool.length),
    [3, 2],
    "plans of a template that names no upstream still stand in for one another",
  );
});

test("no config, or one that cannot be read, leaves nothing to fail over", (t) => {
  const directory = zcodeV2(t);
  assert.deepEqual(readFailoverAccounts(directory), [], "a missing file");
  fs.writeFileSync(path.join(directory, "provider_config.json"), "{not json");
  assert.deepEqual(readFailoverAccounts(directory), [], "a corrupt file");
  fs.writeFileSync(path.join(directory, "provider_config.json"), JSON.stringify({ config: { providerConfigRules: {} } }));
  assert.deepEqual(readFailoverAccounts(directory), [], "no rules");
});

// ---- Automatic models ----

test("a model that two accounts of one pool offer is automatic, backed by those accounts as the catalog lists them", () => {
  const gateway = "http://127.0.0.1:8787";
  const pools = [
    ACCOUNTS.slice(0, 3),
    [{ ...ACCOUNTS[3], origin: gateway }, { ...ACCOUNTS[3], providerId: "gateway-2", origin: gateway }],
  ];
  const listed = [
    { providerId: "zai-api", modelId: "GLM-5.4" },
    { providerId: "zai-api-3", modelId: "GLM-5.4" },
    { providerId: "zai-api-2", modelId: "GLM-5.4" },
    { providerId: "zai-api", modelId: "GLM-5.3" },
    { providerId: "zai-api-2", modelId: "GLM-5.3" },
    { providerId: "zai-api-3", modelId: "GLM-5-Turbo" },
    { providerId: "gateway", modelId: "GLM-5.4" },
    { providerId: "gateway-2", modelId: "GLM-5.3" },
    { providerId: "anthropic", modelId: "claude" },
  ];

  const backing = automaticAccounts(pools, listed);

  assert.deepEqual([...backing.keys()], ["GLM-5.4", "GLM-5.3"], "in the order the catalog first lists each");
  assert.deepEqual(
    backing.get("GLM-5.4").map((account) => account.providerId),
    ["zai-api", "zai-api-3", "zai-api-2"],
    "the catalog's order, not the pool's",
  );
});

test("a model one account offers alone has no automatic entry, in its pool or across pools", () => {
  const alone = [
    { providerId: "zai-api", modelId: "GLM-5.4" },
    { providerId: "zai-api", modelId: "GLM-5.3" },
  ];
  const onePerPool = [
    { providerId: "zai-api", modelId: "GLM-5.4" },
    { providerId: "zai-api-3", modelId: "GLM-5.4" },
  ];

  assert.deepEqual([...automaticAccounts([ACCOUNTS], alone).keys()], [], "in one pool");
  assert.deepEqual(
    [...automaticAccounts([ACCOUNTS.slice(0, 2), ACCOUNTS.slice(2)], onePerPool).keys()],
    [],
    "one account of each pool: nothing to choose within a pool",
  );
  assert.deepEqual(
    [...automaticAccounts([ACCOUNTS.slice(0, 1), ACCOUNTS.slice(2)], onePerPool).keys()],
    [],
    "a lone account is no pool, so its model has a single account behind it",
  );
  assert.deepEqual([...automaticAccounts([], alone).keys()], [], "no pool at all");
});

test("when two pools offer a model, the fuller one backs its automatic entry", () => {
  const gateway = "http://127.0.0.1:8787";
  const local = ["gateway", "gateway-2", "gateway-3"].map((providerId) => ({ ...ACCOUNTS[3], providerId, origin: gateway }));
  const listed = [
    { providerId: "zai-api", modelId: "GLM-5.4" },
    { providerId: "gateway-3", modelId: "GLM-5.4" },
    { providerId: "zai-api-2", modelId: "GLM-5.4" },
    { providerId: "gateway", modelId: "GLM-5.4" },
    { providerId: "gateway-2", modelId: "GLM-5.4" },
  ];

  assert.deepEqual(
    automaticAccounts([ACCOUNTS.slice(0, 2), local], listed).get("GLM-5.4").map((account) => account.providerId),
    ["gateway-3", "gateway", "gateway-2"],
    "the pool with three accounts offering it, its accounts as the catalog lists them",
  );
  assert.deepEqual(
    automaticAccounts([local.slice(0, 2), ACCOUNTS.slice(0, 2)], listed).get("GLM-5.4").map((account) => account.providerId),
    ["gateway", "gateway-2"],
    "between pools of one size, the first",
  );
});

// ---- Reading a failure ----

test("a spent allowance is told by Zhipu's window codes and by its wording, with the reset time it names", () => {
  const now = new Date("2026-12-08T05:00:00Z");

  assert.deepEqual(
    parseQuotaExhaustion("ProviderBusinessError: [1310][Weekly/Monthly Limit Exhausted] 您的 GLM Coding Plan 周额度已用完，将于 2026-12-08 13:50:00 后重置", now),
    { resetAt: RESET },
    "the weekly limit, reset stated in Beijing time",
  );
  assert.deepEqual(
    parseQuotaExhaustion("[1308] 您当前使用 GLM Coding Plan 的 5 小时额度已用完，请在2026-12-08 21:15:02后重试", now),
    { resetAt: new Date("2026-12-08T13:15:02Z") },
    "the 5-hour limit",
  );
  assert.deepEqual(
    parseQuotaExhaustion("[1313] limit exhausted", now),
    {},
    "a window code with no reset time",
  );
  assert.deepEqual(
    parseQuotaExhaustion("Limit exhausted. Please try again after 2026-12-08T06:30:00Z", now),
    { resetAt: new Date("2026-12-08T06:30:00Z") },
    "a reset in UTC is not read as Beijing time",
  );
  assert.deepEqual(
    parseQuotaExhaustion("quota reached; resets at 2026-12-08 14:00:00+08:00", now),
    { resetAt: new Date("2026-12-08T06:00:00Z") },
    "a reset with its offset",
  );
  assert.deepEqual(parseQuotaExhaustion("insufficient_quota: the plan's quota for this window is used up", now), {});
  assert.deepEqual(parseQuotaExhaustion("额度已用完，请稍后再试", now), {});
  assert.deepEqual(parseQuotaExhaustion("配额不足", now), {});
  assert.deepEqual(parseQuotaExhaustion("模型请求失败 (reason=rate_limited, retryable=false)", now), {});
  assert.deepEqual(parseQuotaExhaustion("status 1310: weekly usage limit reached", now), {}, "a window code outside brackets");
});

test("a spent allowance without a usable reset time is still a spent allowance", () => {
  const now = new Date("2026-12-08T05:00:00Z");
  const noResetTime = [
    "insufficient_quota: the plan's quota for this window is used up",
    "额度已用完，请稍后再试",
    "配额不足",
    "模型请求失败 (reason=rate_limited, retryable=false)",
    "status 1310: weekly usage limit reached",
    "额度已用完，2026-12-07 13:50:00 重置",
    "quota exhausted; logged at 2026-12-08 13:50:00 under id 20261208",
    "quota exhausted; the certificate expires at 2030-01-01 00:00:00, retry later",
  ];
  for (const message of noResetTime) {
    assert.deepEqual(parseQuotaExhaustion(message, now), {}, JSON.stringify(message));
  }
});

test("what is not a spent allowance never moves a session", () => {
  const now = new Date("2026-12-08T05:00:00Z");
  const notQuota = [
    "",
    "upstream timeout",
    "[1305] The engine is overloaded, please retry later",
    "[1302] Concurrency limit reached while the quota was fine",
    "[1308] 额度已用完，但同一条消息里有 [1305]",
    "prompt is too long: 210000 tokens exceed the context limit",
    "Insufficient permissions to edit this file",
    "connection reset by peer",
    "模型请求失败 (reason=rate_limited, retryable=true)",
  ];
  for (const message of notQuota) {
    assert.equal(parseQuotaExhaustion(message, now), undefined, JSON.stringify(message));
  }
});

// ---- Reading an allowance ----

test("the quota reply's 5-hour and weekly windows are read the way Zhipu reports them", () => {
  const fiveHourReset = Date.UTC(2026, 11, 8, 6, 0);
  const weeklyReset = 1_764_819_600; // in seconds

  assert.deepEqual(
    parseQuotaPayload({ data: { limits: [
      { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 12.5, currentValue: 1000, usage: 8000, nextResetTime: fiveHourReset },
      { type: "CREDIT_LIMIT", unit: 6, number: 1, percentage: 0, currentValue: 900, usage: 1000, nextResetTime: weeklyReset },
      { type: "TIME_LIMIT", unit: 1, percentage: 0 },
      { type: "TOKENS_LIMIT", unit: 5, number: 1, percentage: 3 },
    ] } }),
    {
      fiveHour: { usedPct: 12.5, resetsAt: new Date(fiveHourReset) },
      // A reported share of at most one gives way to what the totals say.
      weekly: { usedPct: 90, resetsAt: new Date(weeklyReset * 1000) },
    },
    "unit 3 is the 5-hour window, unit 6 the weekly one; a month is neither",
  );
  assert.deepEqual(
    parseQuotaPayload({ data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, used: 250, total: 1000 }] } }),
    { fiveHour: { usedPct: 25 } },
    "without a percentage, used over total",
  );
  assert.equal(parseQuotaPayload({ data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5 }] } }), undefined, "nothing to measure");
  assert.deepEqual(
    parseQuotaPayload({ data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, percentage: 99.6, currentValue: 1000, usage: 1000, nextResetTime: fiveHourReset }] } }),
    { fiveHour: { usedPct: 100, resetsAt: new Date(fiveHourReset) } },
    "totals that are used up are spent, whatever share they round to",
  );
  assert.equal(parseQuotaPayload({ data: { limits: [] } }), undefined);
  assert.equal(parseQuotaPayload({ data: {} }), undefined);
  assert.equal(parseQuotaPayload(null), undefined);
});

test("a window is spent at 100 percent, and an account's headroom is the smaller of its windows", () => {
  assert.deepEqual(exhaustedWindow(used(100, 40)), { usedPct: 100, resetsAt: RESET }, "the 5-hour window");
  assert.deepEqual(exhaustedWindow(used(40, 100, undefined)), { usedPct: 100 }, "the weekly window");
  assert.equal(exhaustedWindow(used(99.9, 99.9)), undefined);
  assert.equal(exhaustedWindow(undefined), undefined);

  assert.equal(quotaHeadroom(used(20, 60)), 40, "the weekly window is the tighter one");
  assert.equal(quotaHeadroom(used(20)), 80);
  assert.equal(quotaHeadroom(undefined), undefined, "unreadable is unknown, not empty");
});

test("allowances are read from each plan's own quota endpoint with its own key, and an unreadable one is unknown", async () => {
  const calls = [];
  const [binglm, lgxglm, ldlglm] = ACCOUNTS;
  const fetch = async (url, init) => {
    calls.push({ url, authorization: init.headers.Authorization });
    if (url.startsWith(ZAI) && init.headers.Authorization === "Bearer " + binglm.apiKey) {
      return { ok: true, json: async () => ({ data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, percentage: 100, nextResetTime: RESET.getTime() }] } }) };
    }
    if (url.startsWith(ZAI) && init.headers.Authorization === "Bearer " + lgxglm.apiKey) {
      return { ok: false, status: 401, json: async () => ({}) };
    }
    throw new Error("connection refused");
  };

  const quotas = await fetchAccountQuotas([binglm, lgxglm, ldlglm, { providerId: "elsewhere", apiKey: "k", origin: "http://127.0.0.1:8787" }], { fetch });

  assert.deepEqual(calls.map((call) => call.url), [
    ZAI + "/api/monitor/usage/quota/limit",
    ZAI + "/api/monitor/usage/quota/limit",
    ZAI + "/api/monitor/usage/quota/limit",
    "http://127.0.0.1:8787/api/monitor/usage/quota/limit",
  ]);
  assert.deepEqual(quotas.get("zai-api"), { fiveHour: { usedPct: 100, resetsAt: RESET } });
  assert.equal(quotas.get("zai-api-2"), undefined, "a refused key");
  assert.equal(quotas.get("zai-api-3"), undefined, "an unreachable endpoint");
  assert.ok(quotas.has("zai-api-3"), "unknown, and known to be unknown");
});

test("a quota endpoint that does not answer in time is given up on", async () => {
  let signal;
  const fetch = (url, init) => new Promise((_, reject) => {
    signal = init.signal;
    init.signal.addEventListener("abort", () => reject(new Error("aborted")));
  });

  const quotas = await fetchAccountQuotas(ACCOUNTS, { fetch, timeoutMs: 5 });

  assert.equal(signal.aborted, true);
  assert.deepEqual([...quotas.keys()], ACCOUNTS.map((account) => account.providerId));
  assert.ok([...quotas.values()].every((quota) => quota === undefined));
});

// ---- Cooldowns ----

test("a spent account is left alone until it resets, and a later failure never shortens that", () => {
  const now = new Date("2026-12-08T05:00:00Z");
  const cooldowns = new FailoverCooldowns();

  assert.equal(cooldowns.active("zai-api", now), undefined, "nothing is known yet");
  cooldowns.mark("zai-api", RESET, "额度已用尽", now);
  assert.deepEqual(cooldowns.active("zai-api", now), { since: now, until: RESET, reason: "额度已用尽" });

  cooldowns.mark("zai-api", new Date("2026-12-08T05:20:00Z"), "again", now);
  assert.equal(cooldowns.active("zai-api", now).until.getTime(), RESET.getTime(), "a shorter wait is not a reprieve");

  const later = new Date("2026-12-08T06:00:00Z");
  cooldowns.mark("zai-api", later, "again", now);
  assert.deepEqual(cooldowns.active("zai-api", now), { since: now, until: later, reason: "again" }, "a longer wait is kept, from when it began");

  assert.equal(cooldowns.active("zai-api", later), undefined, "selectable again at its reset time");
  cooldowns.mark("zai-api", now, "late", now);
  assert.equal(cooldowns.active("zai-api", now), undefined, "a reset time already passed marks nothing");
  assert.equal(UNKNOWN_RESET_COOLDOWN_MS, 15 * 60_000, "an account with no known reset time is tried again a quarter hour on");
});

// ---- Choosing where to continue ----

test("a session goes to the plan whose weekly allowance returns soonest, whatever each has left", () => {
  const now = new Date("2026-12-28T03:24:33Z");
  // What the four plans' quota endpoints said one morning: binglm nearly untouched,
  // with a week ahead of it; ldczcode a sixth gone, its week ending tomorrow.
  const quotas = new Map([
    ["zai-api", usedUntil(5, 1, endsIn(167.5, now))],
    ["zai-api-2", usedUntil(0, 100, endsIn(26.4, now))],
    ["zai-api-3", usedUntil(11, 24, endsIn(44.7, now))],
    ["zai-api-4", usedUntil(1, 16, endsIn(30, now))],
  ]);

  const ranked = rankFailoverCandidates({ accounts: ACCOUNTS, offers: () => true, cooldown: () => undefined, quotas, now });

  assert.deepEqual(ids(ranked), ["zai-api-4", "zai-api-3", "zai-api"], "soonest week first, the fullest of them last; the spent one left out");
  assert.deepEqual(ranked.map((candidate) => candidate.headroom), [84, 76, 95], "what each has left is told apart from where it ranks");
});

test("a weekly reset time that has passed, or that no endpoint gave, leaves a plan to the most left, after the plans whose week is dated", () => {
  const now = new Date("2026-12-28T03:24:33Z");
  const quotas = new Map([
    ["zai-api", usedUntil(5, 1)],
    ["zai-api-2", usedUntil(0, 40, endsIn(-1, now))],
    ["zai-api-3", usedUntil(11, 24, endsIn(44.7, now))],
    ["zai-api-4", usedUntil(1, 16, endsIn(30, now))],
  ]);

  assert.deepEqual(
    ids(rankFailoverCandidates({ accounts: ACCOUNTS, offers: () => true, cooldown: () => undefined, quotas, now })),
    ["zai-api-4", "zai-api-3", "zai-api", "zai-api-2"],
    "the dated weeks first; then by what is left, a reset time an hour old being no date at all",
  );
});

test("plans whose weeks end at the same moment stay in the order given, not by what is left", () => {
  const now = new Date("2026-12-28T03:24:33Z");
  const quotas = new Map([
    ["zai-api", usedUntil(5, 10, endsIn(48, now))],
    ["zai-api-2", usedUntil(0, 90, endsIn(48, now))],
  ]);
  const rank = (accounts) => ids(rankFailoverCandidates({ accounts, offers: () => true, cooldown: () => undefined, quotas, now }));

  assert.deepEqual(rank(ACCOUNTS), ["zai-api", "zai-api-2", "zai-api-3", "zai-api-4"], "the fuller plan does not step ahead of the first");
  assert.deepEqual(rank([ACCOUNTS[2], ACCOUNTS[1], ACCOUNTS[0], ACCOUNTS[3]]), ["zai-api-2", "zai-api", "zai-api-3", "zai-api-4"]);
});

test("sessions moved in one round go to the plans whose week ends soonest first, spread over them", () => {
  const now = new Date("2026-12-28T03:24:33Z");
  const quotas = new Map([
    ["zai-api", usedUntil(5, 1, endsIn(167.5, now))],
    ["zai-api-2", usedUntil(0, 30, endsIn(26.4, now))],
    ["zai-api-3", usedUntil(11, 24, endsIn(44.7, now))],
    ["zai-api-4", usedUntil(1, 16, endsIn(30, now))],
  ]);
  const rank = (assigned) => ids(rankFailoverCandidates({
    accounts: ACCOUNTS, offers: () => true, cooldown: () => undefined, quotas, assigned, now,
  }));

  assert.deepEqual(rank(), ["zai-api-2", "zai-api-4", "zai-api-3", "zai-api"], "in the order their weeks end");
  assert.deepEqual(rank(new Map([["zai-api-2", 1]])), ["zai-api-4", "zai-api-3", "zai-api-2", "zai-api"], "a second wait of 53 hours comes after ldlglm's 45");
  assert.deepEqual(rank(new Map([["zai-api-2", 1], ["zai-api-4", 1]])), ["zai-api-3", "zai-api-2", "zai-api-4", "zai-api"], "53 and 60: ldlglm first now, lgxglm before a second session waits 60");
  assert.deepEqual(rank(new Map([["zai-api-2", 1], ["zai-api-4", 1], ["zai-api-3", 1]])), ["zai-api-2", "zai-api-4", "zai-api-3", "zai-api"], "one session each, and lgxglm's 53 is the shortest wait again");
  assert.deepEqual(rank(new Map([["zai-api-2", 5]])), ["zai-api-4", "zai-api-3", "zai-api-2", "zai-api"], "five sessions in, its 158 hours are still shorter than binglm's week");
  assert.deepEqual(rank(new Map([["zai-api-2", 6]])), ["zai-api-4", "zai-api-3", "zai-api", "zai-api-2"], "the seventh would wait longer than for binglm's week to end");
});

test("with no plan saying when its week ends, a session continues on the plan with the most left of its tighter window", () => {
  const quotas = new Map([
    ["zai-api", used(100, 10)],
    ["zai-api-2", used(80, 30)],
    ["zai-api-3", used(10, 40)],
    ["zai-api-4", undefined],
  ]);

  const ranked = rankFailoverCandidates({
    accounts: ACCOUNTS,
    from: "zai-api",
    origin: ZAI,
    offers: () => true,
    cooldown: (providerId) => providerId === "zai-api" ? { until: RESET } : undefined,
    quotas,
  });

  assert.deepEqual(ids(ranked), ["zai-api-3", "zai-api-4", "zai-api-2"]);
  assert.equal(ranked[0].headroom, 60, "the weekly window leaves less than the 5-hour one");
  assert.equal(ranked[1].headroom, undefined, "an unread allowance ranks as half spent");
  assert.equal(ranked[2].headroom, 20);
});

test("with no plan saying when its week ends, sessions moved in one round spread over the plans that have room", () => {
  const quotas = new Map([
    ["zai-api", used(100, 10)],
    ["zai-api-2", used(5)],
    ["zai-api-3", used(20)],
    ["zai-api-4", used(35)],
  ]);
  const rank = (assigned) => ids(rankFailoverCandidates({
    accounts: ACCOUNTS, from: "zai-api", origin: ZAI, offers: () => true, cooldown: () => undefined, quotas, assigned,
  }));

  assert.deepEqual(rank(), ["zai-api-2", "zai-api-3", "zai-api-4"], "nothing assigned yet");
  assert.deepEqual(rank(new Map([["zai-api-2", 2]])), ["zai-api-3", "zai-api-4", "zai-api-2"], "a plan already carrying sessions yields to fuller ones");
  assert.deepEqual(rank(new Map([["zai-api-3", 3]])), ["zai-api-2", "zai-api-4", "zai-api-3"], "the fourth session of a plan goes elsewhere");
});

test("a plan is passed over when it is spent, cooling, already tried, without the model, or on another upstream", () => {
  const elsewhere = { ...ACCOUNTS[3], providerId: "gateway", origin: "http://127.0.0.1:8787" };
  const base = { accounts: [...ACCOUNTS, elsewhere], from: "zai-api", origin: ZAI };
  const offers = (providerId) => providerId !== "zai-api-4";
  const cooling = (providerId) => providerId === "zai-api-3" ? { until: RESET } : undefined;
  const rank = (extra) => ids(rankFailoverCandidates({ ...base, offers, cooldown: cooling, ...extra }));

  assert.deepEqual(rank({ quotas: new Map([["zai-api-2", used(100, 10)]]) }), [], "spent, cooling, without the model, and on another upstream");
  assert.deepEqual(rank({ quotas: new Map([["zai-api-2", used(10)]]), exclude: ["zai-api-2"] }), [], "already tried in this turn");
  assert.deepEqual(
    ids(rankFailoverCandidates({ ...base, offers, cooldown: () => undefined, quotas: new Map([["zai-api-2", used(10)]]) })),
    ["zai-api-2", "zai-api-3"],
    "a plan no longer cooling can be chosen again",
  );
  const { origin, ...anywhere } = base;
  assert.deepEqual(
    ids(rankFailoverCandidates({ ...anywhere, offers: () => true, cooldown: () => undefined, quotas: new Map() })),
    ["zai-api-2", "zai-api-3", "zai-api-4", "gateway"],
    "without an upstream every plan is a candidate, unread ones ranking equal",
  );
});

test("with no account being left, every account is a candidate, as when an automatic model picks its first", () => {
  const quotas = new Map([["zai-api", used(30)], ["zai-api-2", used(5)], ["zai-api-3", used(100)]]);

  assert.deepEqual(
    ids(rankFailoverCandidates({ accounts: ACCOUNTS, offers: () => true, cooldown: () => undefined, quotas })),
    ["zai-api-2", "zai-api", "zai-api-4"],
    "the fullest first, a spent one left out, an unread one after the readable ones with room",
  );
});

test("the reset time reads as a time of day, tomorrow, or a date", () => {
  const now = new Date(2026, 11, 8, 13, 0);
  assert.equal(describeResetTime(new Date(2026, 11, 8, 13, 50), now), "13:50");
  assert.equal(describeResetTime(new Date(2026, 11, 9, 1, 5), now), "明天 01:05");
  assert.equal(describeResetTime(new Date(2026, 11, 14, 10, 56), now), "12-14 10:56");
});

// ---- The switch ----

test("the failover switch is off until the user switches it on", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-failover-home-"));
  const directory = path.join(home, "plugin-data", "zcode");
  const file = path.join(directory, "failover.json");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  assert.equal(readFailoverEnabled(directory), false, "no file reads as off");

  await writeFailoverEnabled(true, directory);
  assert.equal(readFailoverEnabled(directory), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { version: 1, enabled: true });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "only the user may read or write it");

  await writeFailoverEnabled(false, directory);
  assert.equal(readFailoverEnabled(directory), false);

  for (const content of ["{not json", "null", "[]", '{"version":1,"enabled":"yes"}', '{"version":1}']) {
    fs.writeFileSync(file, content);
    assert.equal(readFailoverEnabled(directory), false, `a file reading ${content} is off`);
  }
  assert.equal(fs.readdirSync(directory).some((name) => name.endsWith(".tmp")), false, "nothing is left behind by the writes");
});

test("the failover settings live under PASEO_HOME", async (t) => {
  const previous = process.env.PASEO_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-failover-paseo-home-"));
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });

  assert.equal(readFailoverEnabled(), false, "a fresh installation does not fail over");
  await writeFailoverEnabled(true);
  assert.equal(readFailoverEnabled(), true);
  assert.deepEqual(
    fs.readdirSync(path.join(home, "plugin-data", "zcode")),
    ["failover.json"],
    "next to the other settings of the plugin",
  );
});

test("the settings contracts carry the switch and name plans, never their keys", () => {
  assert.equal(listFailoverSettingsRpc.name, "zcode.failover.settings.list");
  assert.deepEqual(listFailoverSettingsRpc.input.parse({}), {});
  assert.equal(saveFailoverSettingsRpc.name, "zcode.failover.settings.save");
  assert.deepEqual(saveFailoverSettingsRpc.input.parse({ enabled: true }), { enabled: true });
  assert.throws(() => saveFailoverSettingsRpc.input.parse({}), "the switch is required");
  assert.throws(() => saveFailoverSettingsRpc.input.parse({ enabled: "on" }), "only a real switch saves");

  const result = saveFailoverSettingsRpc.output.parse({
    ok: true,
    error: null,
    settings: { enabled: true, accounts: [{ providerId: "zai-api-2", providerName: "lgxglm", apiKey: "key-lgxglm" }] },
  });
  assert.deepEqual(result.settings.accounts, [{ providerId: "zai-api-2", providerName: "lgxglm" }], "a key never travels with the settings");
  assert.throws(() => saveFailoverSettingsRpc.output.parse({
    ok: true, error: null, settings: { enabled: true, accounts: [{ providerName: "lgxglm" }] },
  }), "a plan is named by its provider id");
});

test("the resume message names the turn it starts and asks only for what is left", () => {
  assert.ok(FAILOVER_RESUME_TEXT.length > 20);
  assert.match(FAILOVER_RESUME_TEXT, /接着完成/);
  assert.match(FAILOVER_RESUME_TEXT, /不要重复/);
});
