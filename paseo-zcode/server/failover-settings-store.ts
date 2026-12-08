import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { usageAccountDataDirectory } from "./usage-account-store";

/**
 * Whether automatic account failover is switched on, kept as one JSON file
 * under the plugin's data directory. It is read for every decision, so the
 * settings screen takes effect without a reload, and it is off until the
 * user switches it on.
 */

type PersistedFile = { version: 1; enabled: boolean };

function failoverSettingsPath(directory?: string): string {
  return join(usageAccountDataDirectory(directory), "failover.json");
}

function parseFile(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return (value as Record<string, unknown>).enabled === true;
}

/** Missing and unreadable settings both read as off. */
export function readFailoverEnabled(directory?: string): boolean {
  try {
    return parseFile(JSON.parse(readFileSync(failoverSettingsPath(directory), "utf8")));
  } catch {
    return false;
  }
}

export async function writeFailoverEnabled(enabled: boolean, directory?: string): Promise<void> {
  const path = failoverSettingsPath(directory);
  const file: PersistedFile = { version: 1, enabled };
  const temporary = `${path}.${process.pid}.tmp`;
  await mkdir(usageAccountDataDirectory(directory), { recursive: true, mode: 0o700 });
  await writeFile(temporary, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}
