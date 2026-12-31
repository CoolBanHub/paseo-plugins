import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

/**
 * Where the plugin's own files are: the tap it starts sessions behind, and
 * the directory it keeps its own data in.
 */

export const TOKEN_USAGE_PLUGIN_ID = "token-usage";

/**
 * Locate this plugin's source directory, where `server/tap/` lives.
 *
 * The plugin server runs as an esbuild CommonJS bundle inside eval(), where
 * import.meta and __dirname do not exist, and the daemon hands a plugin
 * neither its directory nor an environment variable for it. What it does
 * record, for every way of installing a plugin, is its directory in
 * config.json: a local folder as it is, and for a Git, npm or registry
 * installation the copy the daemon keeps under its home. So the directory
 * is read from there, the way the zcode and dsh plugins find theirs.
 * Resolution order: TOKEN_USAGE_PLUGIN_ROOT, then plugins.token-usage.path.
 *
 * A `paseo plugin update` starts the new version before it rewrites that
 * path, and deletes the previous installation once done, so a root read at
 * startup can be the old one: read it again when it matters (see
 * TokenUsage.checkAndListen and sessionWrap) instead of keeping it.
 */
export function resolvePluginSourceRoot(
  pluginId: string = TOKEN_USAGE_PLUGIN_ID,
  paseoHome: string = process.env.PASEO_HOME ?? join(homedir(), ".paseo"),
): string | undefined {
  const fromEnv = process.env.TOKEN_USAGE_PLUGIN_ROOT;
  if (fromEnv && isReadableDirectory(fromEnv)) return fromEnv;
  try {
    const parsed = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8")) as {
      plugins?: Record<string, { path?: unknown }>;
    };
    const path = parsed.plugins?.[pluginId]?.path;
    return typeof path === "string" && isReadableDirectory(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

function isReadableDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The plugin's data directory under PASEO_HOME. */
export function tokenUsageDataDirectory(explicit?: string): string {
  if (explicit) return explicit;
  const paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(paseoHome, "plugin-data", TOKEN_USAGE_PLUGIN_ID);
}

/**
 * The longest a unix socket path may be (macOS allows 104 bytes including
 * the terminating zero; Linux 108).
 */
const MAX_SOCKET_PATH_BYTES = 100;

/**
 * Where the taps report to: a unix socket in the data directory. A home
 * directory too long for a socket path gets a shorter one in the system
 * temporary directory, named after the data directory so that two Paseo
 * instances never share a socket.
 */
export function usageSocketPath(dataDirectory: string): string {
  const preferred = join(dataDirectory, "usage.sock");
  if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_BYTES) return preferred;
  const tag = createHash("sha256").update(dataDirectory).digest("hex").slice(0, 12);
  return join(tmpdir(), `paseo-token-usage-${tag}.sock`);
}

/** Whether the tap can be started from this plugin directory. */
export function tapFilesPresent(pluginRoot: string): boolean {
  const tap = join(pluginRoot, "server", "tap");
  return existsSync(join(tap, "launch.sh")) && existsSync(join(tap, "tap.cjs")) &&
    existsSync(join(tap, "claude-usage.cjs")) && existsSync(join(tap, "codex-usage.cjs"));
}

export function launcherPath(pluginRoot: string): string {
  return join(pluginRoot, "server", "tap", "launch.sh");
}

export function tapPath(pluginRoot: string): string {
  return join(pluginRoot, "server", "tap", "tap.cjs");
}
