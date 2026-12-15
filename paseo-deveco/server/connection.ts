import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ProviderCatalog,
  ProviderCatalogOptions,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderLaunch,
} from "@getpaseo/plugin/server/provider";
import { devecoCatalogCacheKey, resolvePluginSourceRoot } from "./catalog-key.ts";
import { DevecoUsageTracker } from "./usage-stats.ts";

const DEFAULT_CATALOG_CACHE_TTL_MS = 10 * 60_000;
const MAX_CACHED_CATALOGS = 8;

interface CatalogEntry {
  key: string;
  fetchedAt: number;
  catalog: ProviderCatalog;
}

export interface WrapDevecoConnectionOptions {
  launch?: ProviderLaunch;
  now?: () => number;
  catalogCacheFile?: string | null;
  catalogCacheTtlMs?: number;
  paseoHome?: string;
}

function isCatalog(value: unknown): value is ProviderCatalog {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.models) && Array.isArray(record.modes);
}

function readDiskEntries(file: string): CatalogEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      version?: unknown;
      entries?: unknown;
    };
    if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return [];
    return parsed.entries.flatMap((entry): CatalogEntry[] => {
      if (typeof entry !== "object" || entry === null) return [];
      const record = entry as Record<string, unknown>;
      if (
        typeof record.key !== "string" ||
        typeof record.fetchedAt !== "number" ||
        !Number.isFinite(record.fetchedAt) ||
        !isCatalog(record.catalog)
      ) {
        return [];
      }
      return [{ key: record.key, fetchedAt: record.fetchedAt, catalog: record.catalog }];
    });
  } catch {
    return [];
  }
}

function writeDiskEntries(file: string, entries: CatalogEntry[]): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // The disk cache is only an optimization; a read-only home must not stop discovery.
  }
}

function defaultCatalogCacheFile(paseoHome?: string): string {
  const home = paseoHome ?? process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  return join(home, "plugin-data", "deveco", "catalog-cache.json");
}

/**
 * DevEco Code snapshots the workspace before the first prompt so its own UI can
 * revert file changes. Paseo has no file-revert path for this provider, and a
 * large repository made that first snapshot wait about a minute, so disable
 * snapshot tracking for Paseo sessions while keeping the user's other config.
 * Auto-update and the CLI's own version check would also make every session
 * depend on the update service; Paseo exposes its own update check instead.
 */
function sessionDefaults(env: Readonly<Record<string, string>>, launch?: ProviderLaunch): Record<string, string> {
  const next = { ...env };
  const inherited = launch?.env ?? {};
  const unset = (key: string) => next[key] === undefined && inherited[key] === undefined;
  if (unset("DEVECO_CONFIG_CONTENT")) next.DEVECO_CONFIG_CONTENT = JSON.stringify({ snapshot: false });
  if (unset("DEVECO_DISABLE_AUTOUPDATE")) next.DEVECO_DISABLE_AUTOUPDATE = "1";
  if (unset("DEVECO_CLI_SKIP_VERSION_CHECK")) next.DEVECO_CLI_SKIP_VERSION_CHECK = "1";
  return next;
}

/**
 * Wraps the ACP adapter connection with the few cross-cutting pieces the
 * adapter doesn't expose: session launch defaults, a small catalog response
 * cache (so a refresh does not spawn a second `deveco acp` process), and the
 * token/s accounting row derived from the events Paseo already receives.
 */
export function wrapDevecoConnection(
  connection: ProviderConnection,
  options: WrapDevecoConnectionOptions = {},
): ProviderConnection {
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.catalogCacheTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  const cacheFile =
    options.catalogCacheFile === undefined
      ? defaultCatalogCacheFile(options.paseoHome)
      : options.catalogCacheFile;
  const entries = new Map<string, CatalogEntry>();
  if (cacheFile) {
    for (const entry of readDiskEntries(cacheFile)) entries.set(entry.key, entry);
  }
  const tracker = new DevecoUsageTracker();
  const listeners = new Set<(event: ProviderEvent) => void>();
  const pendingCatalogKeys = new Map<string, string>();

  const emit = (event: ProviderEvent) => {
    for (const listener of [...listeners]) listener(event);
  };

  const persist = () => {
    if (!cacheFile) return;
    const recent = [...entries.values()]
      .sort((left, right) => right.fetchedAt - left.fetchedAt)
      .slice(0, MAX_CACHED_CATALOGS);
    writeDiskEntries(cacheFile, recent);
  };

  const cacheKey = (cwd: string | undefined): string => {
    const catalogOptions: ProviderCatalogOptions = cwd
      ? { scope: "workspace", cwd, ...(options.launch ? { launch: options.launch } : {}) }
      : { scope: "global", ...(options.launch ? { launch: options.launch } : {}) };
    try {
      return devecoCatalogCacheKey(
        catalogOptions,
        resolvePluginSourceRoot("deveco", options.paseoHome),
      );
    } catch {
      return "";
    }
  };

  const stopInner = connection.onEvent((event) => {
    if (event.type === "catalog") {
      const key = pendingCatalogKeys.get(event.requestId);
      if (key) {
        pendingCatalogKeys.delete(event.requestId);
        entries.set(key, { key, fetchedAt: now(), catalog: event.catalog });
        persist();
      }
    } else if (event.type === "request.failed") {
      pendingCatalogKeys.delete(event.requestId);
    }
    const derived = tracker.observe(event, now());
    emit(event);
    if (derived) emit(derived);
  });

  return {
    version: connection.version,
    capabilities: connection.capabilities,
    async send(input: ProviderInput) {
      if (input.type === "session.open") {
        input = {
          ...input,
          config: {
            ...input.config,
            env: sessionDefaults(input.config.env, options.launch),
          },
        };
      }
      if (input.type === "catalog") {
        const key = cacheKey(input.cwd);
        if (key) {
          const cached = entries.get(key);
          if (cached && now() - cached.fetchedAt < ttlMs) {
            const requestId = input.requestId;
            const catalog = cached.catalog;
            queueMicrotask(() => emit({ type: "catalog", requestId, catalog }));
            return;
          }
          pendingCatalogKeys.set(input.requestId, key);
        }
      }
      if (input.type === "request.cancel") {
        pendingCatalogKeys.delete(input.requestId);
      }
      return connection.send(input);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      stopInner();
      listeners.clear();
      pendingCatalogKeys.clear();
      await connection.close();
    },
  };
}
