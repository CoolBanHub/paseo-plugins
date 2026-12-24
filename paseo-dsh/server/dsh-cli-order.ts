import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where the dsh the plugin runs may be installed, named as the order file
 * names them, in the order they are looked in by default.
 */
export const DSH_SOURCES = ["desktop", "global", "path", "npx"] as const;
export type DshSource = (typeof DSH_SOURCES)[number];

/** The order file, beside the plugin's other dsh data. */
export function dshCliOrderFile(explicit?: string): string {
  const home = process.env.PASEO_HOME?.trim() || join(process.env.HOME ?? homedir(), ".paseo");
  return explicit ?? join(home, "plugin-data", "dsh", "cli.json");
}

function readOrder(file: string): DshSource[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // No file, or not JSON: nothing is asked for.
    return [];
  }
  const order = (parsed as { order?: unknown } | null)?.order;
  if (!Array.isArray(order)) return [];
  // A name the file does not know is skipped, so a misspelt one costs its
  // source its place and nothing else.
  return order.filter(
    (name): name is DshSource => typeof name === "string" && (DSH_SOURCES as readonly string[]).includes(name),
  );
}

/**
 * The sources to look in, most preferred first: those the order file lists,
 * in the order it lists them, then every other in the default order. The
 * first mention of a source is the one that counts.
 */
export function dshSourceOrder(file: string = dshCliOrderFile()): DshSource[] {
  const listed = [...new Set(readOrder(file))];
  return [...listed, ...DSH_SOURCES.filter((source) => !listed.includes(source))];
}
