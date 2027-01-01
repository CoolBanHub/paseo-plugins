import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_SETTINGS, type GenerativeUiSettings } from "../shared/settings.ts";
import { generativeUiDataDirectory } from "./paths.ts";

/**
 * The plugin's switches, kept as one JSON file under the plugin's data
 * directory. The file is read each time a session opens and each time the
 * settings page asks, so a change takes effect without a reload. All three
 * are on until the user switches one off.
 */

type PersistedFile = { version: 1 } & Partial<GenerativeUiSettings>;

const KEYS = ["injectPrompt", "allowCdn", "confirmFollowUp"] as const;

function settingsPath(directory?: string): string {
  return join(generativeUiDataDirectory(directory), "settings.json");
}

function parseFile(value: unknown): GenerativeUiSettings {
  const settings: GenerativeUiSettings = { ...DEFAULT_SETTINGS };
  if (!value || typeof value !== "object" || Array.isArray(value)) return settings;
  const stored = value as Record<string, unknown>;
  for (const key of KEYS) {
    if (typeof stored[key] === "boolean") settings[key] = stored[key];
  }
  return settings;
}

/** Missing and unreadable settings both read as the defaults. */
export function readSettings(directory?: string): GenerativeUiSettings {
  try {
    return parseFile(JSON.parse(readFileSync(settingsPath(directory), "utf8")));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Stores the switches and resolves to what is stored afterwards. */
export async function writeSettings(settings: GenerativeUiSettings, directory?: string): Promise<GenerativeUiSettings> {
  const path = settingsPath(directory);
  const file: PersistedFile = { version: 1, ...settings };
  const temporary = `${path}.${process.pid}.tmp`;
  await mkdir(generativeUiDataDirectory(directory), { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
  return parseFile(file);
}
