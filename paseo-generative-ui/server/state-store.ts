import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAX_STATE_BYTES } from "../shared/protocol.ts";
import type { StoredWidgetState, WidgetState } from "../shared/state.ts";
import { generativeUiDataDirectory } from "./paths.ts";

/**
 * What widgets remember, kept as one JSON file under the plugin's data
 * directory: a widget key and its last saved state. The file is read on every
 * read and write, so nothing is held in memory to go stale, and a write
 * replaces the file atomically. The oldest states go first once more than
 * MAX_WIDGETS are stored; each is at most MAX_STATE_BYTES.
 */

const MAX_WIDGETS = 300;

type PersistedFile = { version: 1; widgets: Record<string, StoredWidgetState> };

function statesPath(directory?: string): string {
  return join(generativeUiDataDirectory(directory), "widget-states.json");
}

/** A state without its missing halves, ready to store or send. */
export function normalizedState(state: WidgetState): Pick<StoredWidgetState, "model" | "view"> {
  return { model: state.model ?? null, view: state.view ?? null };
}

/** The state as it is stored and measured, in bytes. */
export function serializedState(state: WidgetState): string {
  return JSON.stringify(normalizedState(state));
}

export function stateBytes(state: WidgetState): number {
  return Buffer.byteLength(serializedState(state), "utf8");
}

function parseEntry(value: unknown): StoredWidgetState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const stored = value as Record<string, unknown>;
  if (typeof stored.savedAt !== "number" || !Number.isFinite(stored.savedAt)) return null;
  return {
    model: stored.model === undefined ? null : stored.model,
    view: stored.view === undefined ? null : stored.view,
    savedAt: stored.savedAt,
  };
}

function parseFile(value: unknown): Record<string, StoredWidgetState> {
  const widgets: Record<string, StoredWidgetState> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return widgets;
  const stored = (value as { widgets?: unknown }).widgets;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return widgets;
  for (const [key, entry] of Object.entries(stored as Record<string, unknown>)) {
    const parsed = parseEntry(entry);
    if (parsed && /^[a-f0-9]{16}$/.test(key)) widgets[key] = parsed;
  }
  return widgets;
}

/** A missing, empty or damaged file reads as no states. */
function readAll(directory?: string): Record<string, StoredWidgetState> {
  try {
    return parseFile(JSON.parse(readFileSync(statesPath(directory), "utf8")));
  } catch {
    return {};
  }
}

function oldestFirst(widgets: Record<string, StoredWidgetState>): string[] {
  return Object.entries(widgets)
    .sort(([, left], [, right]) => left.savedAt - right.savedAt)
    .map(([key]) => key);
}

export function readWidgetState(key: string, directory?: string): StoredWidgetState | null {
  return readAll(directory)[key] ?? null;
}

/**
 * Saves a widget's state, replacing what it saved before, and returns what
 * was stored. Throws when the state is past the size limit; nothing is
 * written then.
 */
export async function writeWidgetState(key: string, state: WidgetState, directory?: string): Promise<StoredWidgetState> {
  if (stateBytes(state) > MAX_STATE_BYTES) {
    throw new Error(`界面状态没有保存：太大（最多 ${MAX_STATE_BYTES / 1024} KiB）`);
  }
  const widgets = readAll(directory);
  const stored: StoredWidgetState = { ...normalizedState(state), savedAt: Date.now() };
  widgets[key] = stored;
  // Dropping the oldest keeps the key just written, which is also the newest.
  for (const stale of oldestFirst(widgets).slice(0, -MAX_WIDGETS)) delete widgets[stale];
  const path = statesPath(directory);
  const file: PersistedFile = { version: 1, widgets };
  const temporary = `${path}.${process.pid}.tmp`;
  await mkdir(generativeUiDataDirectory(directory), { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${JSON.stringify(file)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
  return stored;
}
