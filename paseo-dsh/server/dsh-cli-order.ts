import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DSH_SOURCES, type DshSource } from "../shared/dsh-cli.ts";
import { writeFileAtomic } from "./atomic-file.ts";

// The sources are named where both runtimes can read the names: the settings screen lists them too.
export { DSH_SOURCES } from "../shared/dsh-cli.ts";
export type { DshSource } from "../shared/dsh-cli.ts";

/** The order file, beside the plugin's other dsh data. */
export function dshCliOrderFile(explicit?: string): string {
  const home = process.env.PASEO_HOME?.trim() || join(process.env.HOME ?? homedir(), ".paseo");
  return explicit ?? join(home, "plugin-data", "dsh", "cli.json");
}

/** What the order file says. */
export interface DshSourceOrderRead {
  /** The sources the file names that are sources, the first mention of each. */
  listed: DshSource[];
  /**
   * Why the file was not followed as an order: it is there, but is not JSON,
   * or is JSON without an `order` array. Null when it was followed, and when
   * there is none.
   */
  problem: "notJson" | "noOrder" | null;
  /**
   * The names in its `order` that are no source. Each is skipped, so a
   * misspelt one costs its source its place and nothing else.
   */
  unknown: string[];
}

function isSource(name: unknown): name is DshSource {
  return (DSH_SOURCES as readonly unknown[]).includes(name);
}

/** What the order file at `file` says, read as it is written now. */
export function readDshSourceOrder(file: string): DshSourceOrderRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    // No file, or none that can be read: nothing is asked for.
    if (!(error instanceof SyntaxError)) return { listed: [], problem: null, unknown: [] };
    return { listed: [], problem: "notJson", unknown: [] };
  }
  const order = (parsed as { order?: unknown } | null)?.order;
  if (!Array.isArray(order)) return { listed: [], problem: "noOrder", unknown: [] };
  const listed: DshSource[] = [];
  const unknown: string[] = [];
  for (const name of order) {
    if (isSource(name)) {
      // The first mention of a source is the one that counts.
      if (!listed.includes(name)) listed.push(name);
    } else if (!unknown.includes(String(name))) {
      unknown.push(String(name));
    }
  }
  return { listed, problem: null, unknown };
}

/**
 * `listed` as it is named, less what is no source and every repeat, then
 * every other source in the default order.
 */
export function completeSourceOrder(listed: readonly DshSource[]): DshSource[] {
  // Among the sources alone: a name that is no source, dropped here, must not move any other's place.
  const sources = listed.filter(isSource);
  const named = sources.filter((source, index) => sources.indexOf(source) === index);
  return [...named, ...DSH_SOURCES.filter((source) => !named.includes(source))];
}

/**
 * The sources to look in, most preferred first: those the order file lists,
 * in the order it lists them, then every other in the default order. The
 * first mention of a source is the one that counts.
 */
export function dshSourceOrder(file: string = dshCliOrderFile()): DshSource[] {
  return completeSourceOrder(readDshSourceOrder(file).listed);
}

/**
 * Stores the order to look the sources in, naming every source. One that is
 * the default leaves no file: the default is what a missing file asks for,
 * so nothing is written that would only say the same.
 */
export function saveDshSourceOrder(order: readonly DshSource[], file: string = dshCliOrderFile()): void {
  const complete = completeSourceOrder(order);
  if (complete.every((source, index) => source === DSH_SOURCES[index])) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `{\n  "order": ${JSON.stringify(complete)}\n}\n`, { mode: 0o600 });
}
