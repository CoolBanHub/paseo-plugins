import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where the plugin's own files and data live. */

export const REMOTE_BROWSER_PLUGIN_ID = "remote-browser";

export function paseoHome(): string {
  return process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
}

/** The plugin's data directory under PASEO_HOME. */
export function pluginDataDirectory(explicit?: string): string {
  return explicit ?? join(paseoHome(), "plugin-data", REMOTE_BROWSER_PLUGIN_ID);
}

function isPluginRoot(path: string): boolean {
  try {
    return statSync(path).isDirectory() && existsSync(join(path, "runtime", "src", "server.mjs"));
  } catch {
    return false;
  }
}

/**
 * Locate this plugin's source directory. Paseo evaluates the plugin server as
 * an esbuild bundle inside eval(), where import.meta and __dirname do not
 * exist, and the daemon does not pass the directory in an environment
 * variable. It does record every installation's directory in config.json, so
 * read it from there on each call: a plugin update starts the new version
 * before rewriting that path and deletes the old directory afterwards.
 * Resolution order: REMOTE_BROWSER_PLUGIN_ROOT, then plugins.remote-browser.path.
 */
export function resolvePluginSourceRoot(
  pluginId: string = REMOTE_BROWSER_PLUGIN_ID,
  paseoHomePath: string = paseoHome(),
): string | undefined {
  const fromEnv = process.env.REMOTE_BROWSER_PLUGIN_ROOT;
  if (fromEnv && isPluginRoot(fromEnv)) return fromEnv;
  try {
    const parsed = JSON.parse(readFileSync(join(paseoHomePath, "config.json"), "utf8")) as {
      plugins?: Record<string, { path?: unknown }>;
    };
    const path = parsed.plugins?.[pluginId]?.path;
    return typeof path === "string" && isPluginRoot(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

export function browserRuntimeDirectory(pluginRoot: string): string {
  return join(pluginRoot, "runtime");
}
