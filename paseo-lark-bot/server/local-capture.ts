import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Evaluation data for the local-model passes: every call's request and
 * answer, appended to one JSONL file per pass under
 * `<plugin data>/local-model-captures/`. Switched on per host
 * (`localModelCapture`). Recording never changes the outcome of the call and
 * never throws: a full disk costs the record, not the reply.
 *
 * The files are a rolling window, not an archive. Once a file holds twice
 * `LOCAL_CAPTURE_KEEP` records it is rewritten with only its newest
 * `LOCAL_CAPTURE_KEEP`, so a dataset grows up to that many records per pass
 * and then stays there. Records exported from older stores sit next to them
 * as `backfill-<kind>.jsonl` and are left alone.
 */

export const LOCAL_CAPTURE_DIRNAME = "local-model-captures";
/** Records kept per pass once a file has outgrown the window. */
export const LOCAL_CAPTURE_KEEP = 2_000;
/** A file holding this many records is cut back to `LOCAL_CAPTURE_KEEP`. */
const COMPACT_AT = LOCAL_CAPTURE_KEEP * 2;

export type LocalCaptureKind = "rewrite" | "classify" | "consult-review" | "status-review";

const KIND_LABELS: Record<LocalCaptureKind, string> = {
  rewrite: "回复改写",
  classify: "问题分类",
  "consult-review": "咨询复核",
  "status-review": "状态判断",
};

/** The pass a call belongs to, and what it was about. */
export interface LocalCaptureTag {
  kind: LocalCaptureKind;
  /** Chat, topic and the options the call was made with. */
  meta: Record<string, unknown>;
}

/** One line of a capture file. */
export interface LocalCaptureRecord {
  /** Epoch milliseconds. */
  at: number;
  /** Also the file name; `backfill-<kind>` for records exported from older stores. */
  kind: string;
  /** What the call was about: chat, topic and the options it was made with. */
  meta: Record<string, unknown>;
  request: {
    /** The `model` sent, or the provider/model of the agent that ran a backfilled pass. */
    model: string;
    system: string;
    user: string;
    maxTokens: number | null;
    temperature: number | null;
    json: boolean;
    thinking: string;
  };
  response: {
    ok: boolean;
    /** The answer as the pass used it: a leading reasoning block removed. */
    text?: string;
    /** The answer exactly as returned, when there was one. */
    raw?: string;
    finishReason: string | null;
    promptTokens: number | null;
    completionTokens: number | null;
    durationMs: number;
    reason?: string;
  };
}

/** What the last append left in a file, so that the next one need not read it. */
interface FileState {
  size: number;
  lines: number;
}

const fileStates = new Map<string, FileState>();
const reported = new Set<string>();

function statOrNull(path: string): { size: number } | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** Complete lines of the file, and whether its last line lacks the closing newline. */
function scan(path: string): { lines: number; torn: boolean } {
  const text = readFileSync(path, "utf8");
  if (text === "") return { lines: 0, torn: false };
  const lines = text.split("\n");
  const tail = lines.pop();
  return { lines: lines.filter((line) => line.trim()).length, torn: tail !== "" };
}

/** Every record still parseable, oldest first; lines cut short are skipped. */
export function readLocalModelCaptures(path: string): LocalCaptureRecord[] {
  const records: LocalCaptureRecord[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object") records.push(parsed as LocalCaptureRecord);
    } catch {
      // A line a crash cut short.
    }
  }
  return records;
}

/**
 * Append one record to `<dir>/<kind>.jsonl`. Safe to call for every pass:
 * anything that goes wrong is reported once per message and then dropped.
 */
export function appendLocalModelCapture(dir: string, record: LocalCaptureRecord): void {
  try {
    if (!/^[a-z0-9-]+$/.test(record.kind)) throw new Error(`非法的采集类别：${record.kind}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${record.kind}.jsonl`);
    let state = fileStates.get(path);
    let separator = "";
    const stats = statOrNull(path);
    if (!stats) {
      state = { size: 0, lines: 0 };
    } else if (!state || state.size !== stats.size) {
      // First append of this process, or something else touched the file.
      const scanned = scan(path);
      state = { size: stats.size, lines: scanned.lines };
      // A process that died mid-append left half a line; start a new one.
      if (scanned.torn) separator = "\n";
    }
    if (state.lines >= COMPACT_AT) {
      const kept = readLocalModelCaptures(path).slice(-LOCAL_CAPTURE_KEEP);
      const temporary = `${path}.tmp`;
      writeFileSync(temporary, kept.map((entry) => JSON.stringify(entry) + "\n").join(""), { mode: 0o600 });
      renameSync(temporary, path);
      state = { size: statSync(path).size, lines: kept.length };
      separator = "";
    }
    const line = separator + JSON.stringify(record) + "\n";
    appendFileSync(path, line, { mode: 0o600 });
    fileStates.set(path, { size: state.size + Buffer.byteLength(line), lines: state.lines + 1 });
  } catch (error) {
    reportFailure(error);
  }
}

/** Records per file in the directory, keyed by file name without `.jsonl`. */
export function readLocalModelCaptureCounts(dir: string): Record<string, number> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return {};
  }
  const counts: Record<string, number> = {};
  for (const name of names.sort()) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(dir, name);
    try {
      counts[name.slice(0, -".jsonl".length)] = countLines(path);
    } catch {
      // Unreadable: left out rather than reported as empty.
    }
  }
  return counts;
}

/** Same count as `scan`, without parsing: a line that is not blank is a record. */
function countLines(path: string): number {
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).length;
}

/** The pass name as the chat-side reports show it; backfills read `回补 …`. */
export function localCaptureLabel(kind: string): string {
  const backfill = kind.startsWith("backfill-");
  const base = backfill ? kind.slice("backfill-".length) : kind;
  const label = base in KIND_LABELS ? KIND_LABELS[base as LocalCaptureKind] : base;
  return backfill ? `回补 ${label}` : label;
}

function reportFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (reported.has(message)) return;
  reported.add(message);
  console.warn("[lark-bot] 本地模型调用数据没有记录下来", message);
}
