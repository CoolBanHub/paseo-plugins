import { createHash } from "node:crypto";
import type { Hash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseDocument, stringify } from "yaml";
import type { ProviderCatalogOptions } from "@getpaseo/plugin/server/provider";
import { writeFileAtomic } from "./atomic-file.ts";
import { dshCliOrderFile } from "./dsh-cli-order.ts";
import { dshCatalogShape } from "./dsh-labels.ts";

const PROFILE_FILES = ["cordis.yml", "cordis.patch.yml", "package.json", "pnpm-lock.yaml"];
const MODEL_PATCH_ID = "llm-pi-ai";

/**
 * Locate this plugin's source directory. Paseo evaluates the plugin server
 * as an esbuild CommonJS bundle inside eval(), where import.meta and
 * __dirname do not exist, and the daemon hands a plugin neither its
 * directory nor an environment variable for it. What it does record, for
 * every way of installing a plugin, is its directory in config.json: a local
 * folder as it is, and for a Git, npm or registry installation the copy the
 * daemon keeps under its home. So the daemon's config.json is the source of
 * truth instead, read on every call: a `paseo plugin update` starts the new
 * version before it rewrites that path and deletes the previous
 * installation once done, so a root read at startup can be the old one, gone
 * by the next call.
 * Resolution order: DSH_PLUGIN_ROOT, then plugins.dsh.path in
 * PASEO_HOME/config.json. Undefined means source hashing is skipped.
 */
export function resolvePluginSourceRoot(
  pluginId = "dsh",
  paseoHome = process.env.PASEO_HOME ?? join(homedir(), ".paseo"),
): string | undefined {
  const fromEnv = process.env.DSH_PLUGIN_ROOT;
  if (fromEnv && readdirSyncSafe(fromEnv)) return fromEnv;
  try {
    const parsed = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8")) as {
      plugins?: Record<string, { path?: unknown }>;
    };
    const path = parsed.plugins?.[pluginId]?.path;
    return typeof path === "string" && readdirSyncSafe(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

function readdirSyncSafe(path: string): boolean {
  try {
    readdirSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Hash every plugin source that can shape discovery results: the server
 * entry, the server/ modules, and package.json (dependency bumps). Paseo
 * persists discovered settings per agent and only re-discovers when the
 * catalog cache key changes, so any plugin update must change the key —
 * otherwise stale labels and options keep serving after a reload. Source
 * bytes are the only marker that moves with every edit without a manual
 * version bump. A missing source root (bundled copy without a directory
 * entry) degrades to hashing only dshCatalogShape below, and so does one
 * that is gone while it is read: Paseo asks for the key to find out whether
 * the catalog changed, and a key that fails to compute is no answer.
 */
function hashPluginSources(hash: Hash, pluginRoot: string): void {
  const serverDir = join(pluginRoot, "server");
  const sources = [
    join(pluginRoot, "package.json"),
    join(pluginRoot, "index.server.ts"),
    ...tsFilesIn(serverDir),
  ];
  for (const path of sources) {
    hash.update(path);
    try {
      hash.update(readFileSync(path));
    } catch {
      hash.update("<missing>");
    }
  }
}

/** The server modules of an installation, or none once it is gone: an update deletes the previous one under a running plugin. */
function tsFilesIn(serverDir: string): string[] {
  try {
    return readdirSync(serverDir)
      .filter((file) => file.endsWith(".ts"))
      .sort()
      .map((file) => join(serverDir, file));
  } catch {
    return [];
  }
}

/** Invalidate the catalog when a dsh profile, the execution environment or the dsh discovered changes. */
export function dshCatalogCacheKey(
  options: ProviderCatalogOptions,
  profileRoot = join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "profiles"),
  pluginRoot: string | undefined = resolvePluginSourceRoot(),
  cliOrderFile: string = dshCliOrderFile(),
): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify({
    scope: options.scope,
    cwd: options.scope === "workspace" ? options.cwd : undefined,
    command: options.launch?.command,
    args: options.launch?.args,
    env: Object.entries(options.launch?.env ?? {}).sort(([left], [right]) => left.localeCompare(right)),
  }));

  // Discovery surfaces this plugin's hardcoded labels (modes, permission
  // presets) too, and Paseo persists them per agent — without this
  // fingerprint a plugin-side label change would keep serving the cached
  // English strings until something else invalidates the key.
  hash.update(dshCatalogShape);
  if (pluginRoot) {
    try {
      hashPluginSources(hash, pluginRoot);
    } catch {
      // The configured root vanished or lost its server directory; the
      // shape fingerprint above still covers the label tables.
    }
  }

  // Which dsh answers discovery follows the order the sources are looked
  // in, and another dsh may offer other models.
  hash.update("cli-order");
  try {
    hash.update(readFileSync(cliOrderFile));
  } catch {
    hash.update("<missing>");
  }

  for (const profile of ["acp", "web"]) {
    for (const file of PROFILE_FILES) {
      hash.update(`${profile}/${file}`);
      try {
        hash.update(readFileSync(join(profileRoot, profile, file)));
      } catch {
        hash.update("<missing>");
      }
    }
  }

  return hash.digest("hex");
}

function readPatchList(profileRoot: string): Array<{
  id?: unknown;
  config?: { providers?: Record<string, Record<string, unknown>> };
}> {
  const patchPath = join(profileRoot, "cordis.patch.yml");
  const document = parseDocument(readFileSync(patchPath, "utf8"), {
    customTags: [{
      tag: "tag:yaml.org,2002:js",
      resolve: (source: string) => source,
      identify: () => false,
    }],
  });
  if (document.errors.length) {
    throw new Error(`Could not parse dsh Web profile: ${document.errors[0].message}`);
  }

  return document.toJS() as Array<{
    id?: unknown;
    config?: { providers?: Record<string, Record<string, unknown>> };
  }>;
}

type ProviderConfig = Record<string, unknown>;

/** Keep only the non-secret route fields dsh needs to reach a provider. */
function providerRoute(provider: ProviderConfig | undefined): ProviderConfig | undefined {
  if (!provider || typeof provider.api !== "string" || typeof provider.baseURL !== "string") return undefined;
  return {
    api: provider.api,
    baseURL: provider.baseURL,
    ...(typeof provider.apiKeyEnv === "string" ? { apiKeyEnv: provider.apiKeyEnv } : {}),
  };
}

/**
 * Build an ACP overlay from every `llm-pi-ai` provider the Web profile
 * defines models for. Mirroring only the legacy `bai` route meant a model
 * added under any other provider in dsh Web (a second endpoint, a local
 * runtime) never reached Paseo's catalog, and refreshing re-read the same
 * four entries.
 *
 * The ACP profile stays authoritative for a provider it already declares:
 * its endpoint and credential reference win. Providers only Web knows about
 * take their route from Web so the models stay usable. Inline API keys are
 * never copied — only `apiKeyEnv` names survive into the overlay file.
 */
export function writeWebModelOverlay(
  acpProfileRoot: string,
  webProfileRoot: string,
  outputPath: string,
): string[] {
  const acpProviders =
    readPatchList(acpProfileRoot).find((patch) => patch?.id === MODEL_PATCH_ID)?.config?.providers ?? {};
  const webProviders =
    readPatchList(webProfileRoot).find((patch) => patch?.id === MODEL_PATCH_ID)?.config?.providers ?? {};

  const providers: Record<string, Record<string, unknown>> = {};
  const ids: string[] = [];
  for (const [providerId, webProvider] of Object.entries(webProviders)) {
    const models = webProvider?.models;
    if (!Array.isArray(models) || models.length === 0) continue;

    const modelIds = models.map((model) => {
      if (!model || typeof model !== "object" || typeof (model as { id?: unknown }).id !== "string") {
        throw new Error(`dsh Web profile contains a ${providerId} model without an id`);
      }
      return (model as { id: string }).id;
    });
    const acpProvider = acpProviders[providerId];
    const route = providerRoute(acpProvider) ?? providerRoute(webProvider);
    if (!route) {
      throw new Error(`dsh profiles must define ${providerId}.api and ${providerId}.baseURL`);
    }
    const displayName =
      typeof webProvider.displayName === "string" ? webProvider.displayName :
      typeof acpProvider?.displayName === "string" ? acpProvider.displayName : undefined;

    providers[providerId] = {
      ...route,
      ...(displayName === undefined ? {} : { displayName }),
      models,
    };
    ids.push(...modelIds);
  }
  if (ids.length === 0) {
    throw new Error(`dsh Web profile does not define any ${MODEL_PATCH_ID} models in ${join(webProfileRoot, "cordis.patch.yml")}`);
  }

  const overlay = [{
    id: MODEL_PATCH_ID,
    config: { providers },
  }];

  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileAtomic(outputPath, stringify(overlay), { mode: 0o600 });
  return ids;
}

export interface ModelOverlayResolution {
  /** Overlay patch to mount; undefined spawns dsh without the Web model overlay. */
  path?: string;
  /** Model ids in the freshly written overlay; empty when degraded. */
  ids: string[];
  /** Why a previously-written overlay or no overlay is being used. */
  degradedReason?: string;
}

/**
 * Resolve the Web model overlay for one spawn, degrading instead of failing.
 *
 * `writeWebModelOverlay` requires both profiles to be present and well-formed,
 * which used to abort every session open and catalog probe when the Web
 * profile was mid-edit or not yet initialized. A failure now reuses the last
 * successfully written overlay (same fixed path), and only when none exists
 * does the spawn proceed without the overlay — dsh falls back to its own ACP
 * profile models and the next successful refresh restores the full list.
 */
export function resolveModelOverlay(
  acpProfileRoot: string,
  webProfileRoot: string,
  outputPath: string,
): ModelOverlayResolution {
  try {
    return { path: outputPath, ids: writeWebModelOverlay(acpProfileRoot, webProfileRoot, outputPath) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (existsSync(outputPath)) {
      try {
        if (statSync(outputPath).size > 0) {
          return { path: outputPath, ids: [], degradedReason: reason };
        }
      } catch {
        // Fall through to the no-overlay path.
      }
    }
    return { ids: [], degradedReason: reason };
  }
}
