import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderCatalogOptions } from "@getpaseo/plugin/server/provider";

function isReadableDir(path: string): boolean {
  try {
    readdirSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Locate the plugin's source directory for catalog invalidation. */
export function resolvePluginSourceRoot(
  pluginId = "deveco",
  paseoHome = process.env.PASEO_HOME ?? join(homedir(), ".paseo"),
): string | undefined {
  const fromEnv = process.env.DEVECO_PLUGIN_ROOT;
  if (fromEnv && isReadableDir(fromEnv)) return fromEnv;
  try {
    const parsed = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8")) as {
      plugins?: Record<string, { path?: unknown }>;
    };
    const path = parsed.plugins?.[pluginId]?.path;
    return typeof path === "string" && isReadableDir(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

function hashFile(hash: ReturnType<typeof createHash>, label: string, path: string): void {
  hash.update(label);
  try {
    const stats = statSync(path);
    hash.update(`${stats.mtimeMs}:${stats.size}`);
  } catch {
    hash.update("<missing>");
  }
}

function hashPluginSources(hash: ReturnType<typeof createHash>, pluginRoot: string): void {
  const serverDir = join(pluginRoot, "server");
  const sources = [
    join(pluginRoot, "package.json"),
    join(pluginRoot, "index.server.ts"),
    ...readdirSync(serverDir)
      .filter((file) => file.endsWith(".ts"))
      .sort()
      .map((file) => join(serverDir, file)),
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

function statSignature(path: string): string {
  try {
    const stats = statSync(path);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return "<missing>";
  }
}

/**
 * Hash a workspace config only when it exists. A workspace without its own
 * deveco.jsonc must produce the same key as the global catalog, so Paseo
 * shares one discovery across every such workspace instead of starting a
 * `deveco acp` process per workspace.
 */
function hashProjectConfig(
  hash: ReturnType<typeof createHash>,
  cwd: string,
  relative: string,
): void {
  try {
    const content = readFileSync(join(cwd, relative));
    hash.update(`project:${relative}`);
    hash.update(content);
  } catch {
    // No project config in this workspace; it shares the global catalog.
  }
}

/**
 * Paseo caches the discovered catalog by this key and shares equal keys
 * across the global target and every workspace target. DevEco Code's global
 * models and modes depend on the installed CLI, user config, login state and
 * this plugin's labels; a workspace only gets its own key when it overrides
 * the catalog with a project deveco.jsonc, so an ordinary workspace reuses
 * the global probe instead of spawning another CLI process.
 */
export function devecoCatalogCacheKey(
  options: ProviderCatalogOptions,
  pluginRoot: string | undefined = resolvePluginSourceRoot(),
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const hash = createHash("sha256");
  hash.update("deveco-acp");
  hash.update(JSON.stringify({
    command: options.launch?.command,
    args: options.launch?.args,
    env: Object.entries(options.launch?.env ?? {}).sort(([left], [right]) => left.localeCompare(right)),
  }));

  if (options.launch) {
    hashFile(hash, "command", options.launch.command);
    for (const arg of options.launch.args) {
      if (arg.startsWith("/") || /^[A-Za-z]:[\\/]/.test(arg)) hashFile(hash, `arg:${arg}`, arg);
    }
  }

  if (pluginRoot) {
    try {
      hashPluginSources(hash, pluginRoot);
    } catch {
      // The configured directory vanished; the CLI and config inputs still key the catalog.
    }
  }

  const userConfig = env.XDG_CONFIG_HOME
    ? join(env.XDG_CONFIG_HOME, "deveco")
    : join(home, ".config", "deveco");
  for (const file of ["config.json", "deveco.json", "deveco.jsonc"]) {
    hashFile(hash, `user:${file}`, join(userConfig, file));
  }
  const dataHome = env.XDG_DATA_HOME
    ? join(env.XDG_DATA_HOME, "deveco")
    : join(home, ".local", "share", "deveco");
  hashFile(hash, "auth", join(dataHome, "auth.json"));

  if (options.scope === "workspace") {
    for (const relative of ["deveco.jsonc", join(".deveco", "deveco.jsonc")]) {
      hashProjectConfig(hash, options.cwd, relative);
    }
  }

  return hash.digest("hex");
}
