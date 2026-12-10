import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { RESERVED_ENV_KEYS, envKeyPattern, providerIdPattern, type ProviderInput, type ProviderView } from "../shared/contracts.ts";
import { isMenuModel, menuModelId, ownModelDescription, parseMenuModelId, vendorModelId } from "../shared/model-id.ts";

/**
 * Provider configuration and API keys, kept under the plugin's data
 * directory. Keys live in their own 0600 files and never enter Paseo config
 * or the renderer; providers.json is 0600 inside a 0700 directory. Env
 * values never hold the key itself — they use the "${API_KEY}" placeholder.
 */

export type StoredModel = {
  id: string;
  label: string;
  description?: string;
  contextWindow?: number;
  /** Written only when switched off; absent means the model is in the picker. */
  enabled?: boolean;
};

export type StoredAliases = { opus?: string; sonnet?: string; haiku?: string };

export type StoredProvider = {
  id: string;
  label: string;
  baseUrl: string;
  protocol: "anthropic" | "chat";
  authHeader: "bearer" | "x-api-key";
  enabled: boolean;
  models: StoredModel[];
  env: Record<string, string>;
  aliasOverrides: StoredAliases;
  updatedAt: string;
};

/** A model as it appears in Paseo's Claude model picker. */
export type MenuModel = {
  id: string;
  label: string;
  description: string;
  contextWindow?: number;
  provider: StoredProvider;
};

const LOOPLBACK = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;

/** https-only except loopback (local vLLM/Ollama), no credentials/query/hash. */
export function normalizeBaseUrl(input: string): string {
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new Error("API 地址格式不正确");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("API 地址必须是 http(s)");
  if (parsed.protocol === "http:" && !LOOPLBACK.test(parsed.hostname)) throw new Error("仅本地回环地址允许 http，其他地址必须使用 https");
  if (parsed.username || parsed.password) throw new Error("API 地址不能携带账号密码");
  if (parsed.search || parsed.hash) throw new Error("API 地址不能携带查询参数");
  return parsed.toString().replace(/\/+$/, "");
}

export function normalizeApiKey(value: string): string {
  const key = value.trim();
  if (key.length < 8 || key.length > 512 || /[\s\u0000-\u001f\u007f]/.test(key)) throw new Error("API Key 格式不正确");
  return key;
}

function sameBaseUrl(left: string, right: string): boolean {
  try {
    return normalizeBaseUrl(left) === normalizeBaseUrl(right);
  } catch {
    return left.trim().replace(/\/+$/, "") === right.trim().replace(/\/+$/, "");
  }
}

/**
 * Resolves the key for an endpoint probe (model discovery / connectivity test):
 * an explicit key always wins; otherwise the stored key is reused only if the
 * target baseUrl still matches the saved provider, preventing credential leaks
 * to a changed host or path.
 */
export function resolveEndpointApiKey(
  registry: Pick<ModelRegistry, "providerById" | "apiKey">,
  options: { providerId?: string; baseUrl: string; apiKey?: string },
): string {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  if (options.apiKey?.trim()) return normalizeApiKey(options.apiKey);
  if (!options.providerId) throw new Error("请先填写 API Key");
  const existing = registry.providerById(options.providerId);
  if (!existing) throw new Error("请先填写 API Key");
  if (!sameBaseUrl(existing.baseUrl, baseUrl)) {
    throw new Error("API 地址已变更，请重新输入 API Key");
  }
  const stored = registry.apiKey(options.providerId);
  if (!stored) throw new Error("请先填写 API Key");
  return stored;
}

/**
 * Whether a session's model is served by this registry. A broken
 * providers.json makes the store throw; only a session that picked one of our
 * menu models needs the answer, so every other Claude session keeps working
 * while the file is being repaired.
 */
export function ownsSessionModel(registry: Pick<ModelRegistry, "isOwnMenuModel">, model: unknown): boolean {
  try {
    return registry.isOwnMenuModel(model);
  } catch (error) {
    if (typeof model === "string" && isMenuModel(model)) throw error;
    console.warn("[claude-models] 无法读取 Provider 配置，按未使用自定义模型继续", error);
    return false;
  }
}

const slugPattern = /^[a-z0-9][a-z0-9-]{0,31}$/;

function slugify(label: string): string {
  const slug = label.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return slugPattern.test(slug) ? slug : "provider";
}

export function dataDirectory(explicit?: string): string {
  if (explicit) return explicit;
  const paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(paseoHome, "plugin-data", "claude-models");
}

type PersistedFile = { version: 1; providers: StoredProvider[] };

function parseEnv(value: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return env;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!envKeyPattern.test(key) || typeof entry !== "string" || entry.length > 2_000) continue;
    if (RESERVED_ENV_KEYS.includes(key)) continue;
    env[key] = entry;
  }
  return env;
}

function parseAliases(value: unknown): StoredAliases {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const pick = (key: "opus" | "sonnet" | "haiku"): string | undefined =>
    typeof record[key] === "string" && (record[key] as string).length <= 128 ? record[key] as string : undefined;
  const aliases: StoredAliases = {};
  const opus = pick("opus");
  const sonnet = pick("sonnet");
  const haiku = pick("haiku");
  if (opus) aliases.opus = opus;
  if (sonnet) aliases.sonnet = sonnet;
  if (haiku) aliases.haiku = haiku;
  return aliases;
}

function parseProvidersFile(value: unknown): StoredProvider[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("providers.json 格式不正确");
  }
  const providers = (value as Record<string, unknown>).providers;
  if (!Array.isArray(providers)) {
    throw new Error("providers.json 缺少 providers 列表");
  }
  const parsed: StoredProvider[] = [];
  for (const entry of providers) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== "string" || !providerIdPattern.test(record.id) || typeof record.label !== "string" || typeof record.baseUrl !== "string"
      || (record.protocol !== "anthropic" && record.protocol !== "chat")
      || (record.authHeader !== "bearer" && record.authHeader !== "x-api-key")
      || typeof record.enabled !== "boolean" || typeof record.updatedAt !== "string" || !Array.isArray(record.models)) continue;
    const models: StoredModel[] = [];
    for (const model of record.models) {
      if (!model || typeof model !== "object" || Array.isArray(model)) continue;
      const m = model as Record<string, unknown>;
      if (typeof m.id !== "string" || typeof m.label !== "string") continue;
      models.push({
        id: m.id, label: m.label,
        ...(typeof m.description === "string" ? { description: m.description } : {}),
        ...(typeof m.contextWindow === "number" && Number.isInteger(m.contextWindow) && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
        ...(m.enabled === false ? { enabled: false } : {}),
      });
    }
    if (!models.length) continue;
    parsed.push({
      id: record.id, label: record.label, baseUrl: record.baseUrl, protocol: record.protocol, authHeader: record.authHeader,
      enabled: record.enabled, models, env: parseEnv(record.env), aliasOverrides: parseAliases(record.aliasOverrides), updatedAt: record.updatedAt,
    });
  }
  return parsed;
}

export type ModelRegistryOptions = {
  directory?: string;
  now?: () => string;
};

export type ModelRegistry = ReturnType<typeof createModelRegistry>;

export function createModelRegistry(options: ModelRegistryOptions = {}) {
  const root = dataDirectory(options.directory);
  const providersPath = join(root, "providers.json");
  const keysDirectory = join(root, "keys");
  const now = options.now ?? (() => new Date().toISOString());

  // Serialized writes keep providers.json consistent across concurrent saves.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const task = queue.then(work, work);
    queue = task.catch(() => undefined);
    return task;
  };

  async function atomicWrite(path: string, content: string, mode: 0o600 | 0o700): Promise<void> {
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, content, { mode });
    await chmod(temporary, mode);
    await rename(temporary, path);
  }

  // Only ENOENT represents a clean empty store; any read/parse/schema failure
  // surfaces loudly so callers never treat a corrupt file as empty and overwrite it.
  function readProviders(): StoredProvider[] {
    let raw: string;
    try {
      raw = readFileSync(providersPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`无法读取 providers.json（已保留原文件）：${detail}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`providers.json 已损坏（JSON 解析失败），已保留现场（${providersPath}），请先检查或修复后再操作`);
    }
    try {
      return parseProvidersFile(parsed);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${detail}，已保留现场（${providersPath}），请先检查或修复后再操作`);
    }
  }

  /** Enabled providers with a working key; only these join the menu. */
  const enabledProviders = (): StoredProvider[] =>
    readProviders().filter((provider) => provider.enabled && readKey(provider.id) !== null);

  function keyPath(id: string): string {
    if (!providerIdPattern.test(id)) throw new Error("Provider ID 含非法字符");
    const keysRoot = resolve(keysDirectory);
    const target = resolve(keysRoot, `${id}.secret`);
    const rel = relative(keysRoot, target);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
      throw new Error("Provider ID 含非法字符");
    }
    return target;
  }

  function readKey(id: string): string | null {
    const path = keyPath(id);
    try {
      return normalizeApiKey(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
  }

  /**
   * The enabled provider a model id belongs to. A scoped id names its
   * provider directly; an id without a resolvable scope (a bare vendor id,
   * or a menu id from before provider scopes) goes to the first enabled
   * provider listing it, and a scope whose provider is gone degrades to its
   * remainder the same way — so sessions survive a provider being disabled
   * or removed. Ownership ignores the "[1m]" switch.
   */
  function resolveProvider(model: string): StoredProvider | null {
    const { scope, remainder, whole } = parseMenuModelId(model);
    const listing = (wanted: string) => enabledProviders()
      .find((provider) => provider.models.some((entry) => vendorModelId(entry.id) === wanted));
    if (scope) {
      const scoped = enabledProviders().find((provider) => provider.id === scope
        && provider.models.some((entry) => vendorModelId(entry.id) === vendorModelId(remainder)));
      if (scoped) return scoped;
    }
    const byWhole = listing(vendorModelId(whole));
    return byWhole ?? (scope ? listing(vendorModelId(remainder)) ?? null : null);
  }

  function uniqueId(existing: StoredProvider[], keepId: string | undefined, label: string): string {
    const taken = new Set(existing.filter((provider) => provider.id !== keepId).map((provider) => provider.id));
    const base = slugify(label);
    if (keepId && providerIdPattern.test(keepId) && !taken.has(keepId)) return keepId;
    if (!taken.has(base)) return base;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!taken.has(candidate)) return candidate;
    }
    throw new Error("Provider 数量过多");
  }

  async function persist(providers: StoredProvider[]): Promise<void> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const file: PersistedFile = { version: 1, providers };
    await atomicWrite(providersPath, `${JSON.stringify(file, null, 2)}\n`, 0o600);
  }

  return {
    root,
    /** All configured providers, enabled or not, in save order. */
    list: (): StoredProvider[] => readProviders(),
    /** Enabled providers with a working key; only these join the menu. */
    enabled: (): StoredProvider[] => enabledProviders(),
    providerById: (id: string): StoredProvider | undefined => readProviders().find((provider) => provider.id === id),
    apiKey: (id: string): string | null => readKey(id),

    async save(input: ProviderInput): Promise<StoredProvider> {
      if (input.id !== undefined && !providerIdPattern.test(input.id)) {
        throw new Error("Provider ID 含非法字符");
      }
      const baseUrl = normalizeBaseUrl(input.baseUrl);
      const models = input.models.map((model) => ({
        id: model.id,
        label: (model.label ?? "").trim() || model.id,
        ...(model.description ? { description: model.description } : {}),
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        ...(model.enabled === false ? { enabled: false } : {}),
      }));
      const modelIds = new Set(models.map((model) => model.id));
      for (const [key, value] of Object.entries(input.env ?? {})) {
        if (RESERVED_ENV_KEYS.includes(key)) throw new Error(`环境变量 ${key} 由插件接管，不能在 Provider 里配置`);
        if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`环境变量 ${key} 的值含非法字符`);
      }
      const aliasOverrides: StoredAliases = {};
      for (const alias of ["opus", "sonnet", "haiku"] as const) {
        const chosen = input.aliasOverrides?.[alias];
        if (!chosen) continue;
        if (!modelIds.has(chosen)) throw new Error(`别名 ${alias} 指向的模型不在列表里：${chosen}`);
        aliasOverrides[alias] = chosen;
      }
      return enqueue(async () => {
        const providers = readProviders();
        const id = uniqueId(providers, input.id, input.label);
        const existing = providers.find((provider) => provider.id === id);
        const suppliedKey = input.apiKey?.trim() ? normalizeApiKey(input.apiKey) : null;
        if (!suppliedKey) {
          if (existing && !sameBaseUrl(existing.baseUrl, baseUrl)) {
            throw new Error("API 地址已变更，请重新输入 API Key");
          }
          if (!existing || !readKey(id)) throw new Error("请先填写 API Key");
        }
        if (suppliedKey) {
          await mkdir(keysDirectory, { recursive: true, mode: 0o700 });
          await atomicWrite(keyPath(id), `${suppliedKey}\n`, 0o600);
        }
        const stored: StoredProvider = {
          id, label: input.label, baseUrl, protocol: input.protocol, authHeader: input.authHeader,
          enabled: input.enabled ?? true, models, env: input.env ?? {}, aliasOverrides, updatedAt: now(),
        };
        const index = providers.findIndex((provider) => provider.id === id);
        if (index >= 0) providers[index] = stored;
        else providers.push(stored);
        await persist(providers);
        return stored;
      });
    },

    async remove(id: string): Promise<boolean> {
      if (!providerIdPattern.test(id)) throw new Error("Provider ID 含非法字符");
      return enqueue(async () => {
        const providers = readProviders();
        const next = providers.filter((provider) => provider.id !== id);
        if (next.length === providers.length) return false;
        await persist(next);
        await rm(keyPath(id), { force: true }).catch(() => undefined);
        return true;
      });
    },

    /**
     * The menu entries contributed to the Claude provider, in menu order. A
     * model switched off leaves the menu but nothing else: sessions already
     * on it keep resolving to their provider, and aliases still name it.
     */
    menuModels(): MenuModel[] {
      const entries: MenuModel[] = [];
      for (const provider of enabledProviders()) {
        // One provider listing an id twice still yields one entry; the same
        // id under another provider gets its own scoped menu entry.
        const seen = new Set<string>();
        for (const model of provider.models) {
          if (model.enabled === false) continue;
          const id = menuModelId(provider.id, model.id);
          if (seen.has(id)) continue;
          seen.add(id);
          entries.push({
            id,
            label: model.label,
            description: ownModelDescription(provider.label),
            ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
            provider,
          });
        }
      }
      return entries;
    },

    /** Whether a model id is one of the enabled providers' menu ids. */
    isOwnMenuModel: (model: unknown): model is string => isMenuModel(model) && resolveProvider(model) !== null,

    /** The enabled provider a menu model id (or vendor id) belongs to. */
    providerForModel: (model: string): StoredProvider | null => resolveProvider(model),

    /** Renderer-facing views: configuration without the key, only its hint. */
    views: (): ProviderView[] => readProviders().map((provider) => {
      const key = readKey(provider.id);
      return {
        id: provider.id,
        label: provider.label,
        baseUrl: provider.baseUrl,
        protocol: provider.protocol,
        authHeader: provider.authHeader,
        enabled: provider.enabled,
        models: provider.models,
        env: provider.env,
        aliasOverrides: provider.aliasOverrides,
        keyConfigured: key !== null,
        keyHint: key ? `••••${key.slice(-4)}` : null,
        updatedAt: provider.updatedAt,
      };
    }),
  };
}
