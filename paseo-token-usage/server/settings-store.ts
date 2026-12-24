import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TOKEN_USAGE_PROVIDERS, type TokenUsageProvider } from "../shared/usage.ts";
import { tokenUsageDataDirectory } from "./paths.ts";

/**
 * Which providers' sessions get token usage rows, kept as one JSON file under
 * the plugin's data directory. It is read each time a session opens, so the
 * settings screen takes effect without a reload, and both are on until the
 * user switches one off.
 */

export type UsageSwitches = Record<TokenUsageProvider, boolean>;

const DEFAULTS: UsageSwitches = { claude: true, codex: true };

type PersistedFile = { version: 1 } & Partial<UsageSwitches>;

function switchesPath(directory?: string): string {
  return join(tokenUsageDataDirectory(directory), "settings.json");
}

function parseFile(value: unknown): UsageSwitches {
  const switches: UsageSwitches = { ...DEFAULTS };
  if (!value || typeof value !== "object" || Array.isArray(value)) return switches;
  const stored = value as Record<string, unknown>;
  for (const provider of TOKEN_USAGE_PROVIDERS) {
    if (typeof stored[provider] === "boolean") switches[provider] = stored[provider];
  }
  return switches;
}

/** Missing and unreadable settings both read as switched on for both providers. */
export function readUsageSwitches(directory?: string): UsageSwitches {
  try {
    return parseFile(JSON.parse(readFileSync(switchesPath(directory), "utf8")));
  } catch {
    return { ...DEFAULTS };
  }
}

export async function writeUsageSwitches(switches: UsageSwitches, directory?: string): Promise<void> {
  const path = switchesPath(directory);
  const file: PersistedFile = { version: 1, ...switches };
  const temporary = `${path}.${process.pid}.tmp`;
  await mkdir(tokenUsageDataDirectory(directory), { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}
