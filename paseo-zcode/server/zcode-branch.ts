import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Which conversation branch ZCode shows for a session, as its session store
 * records it. A rewind deletes nothing: it notes the messages kept and where
 * the old branch was cut. The app-server still returns every persisted message
 * and does not expose this record over the stdio protocol, so a replay has to
 * select the active branch the way ZCode itself does.
 */
export interface ZcodeRevert {
  targetMessageID?: string;
  createdMessageID?: string;
  keptMessageIDs?: string[];
  branchCutAfterMessageID?: string;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** The session store keeps the record as JSON; anything else is no record. */
export function parseZcodeRevert(value: unknown): ZcodeRevert | undefined {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const targetMessageID = readString(record.targetMessageID);
  const createdMessageID = readString(record.createdMessageID);
  const branchCutAfterMessageID = readString(record.branchCutAfterMessageID);
  const kept = Array.isArray(record.keptMessageIDs)
    ? record.keptMessageIDs.filter((id): id is string => typeof id === "string" && id.length > 0)
    : undefined;
  if (!targetMessageID && !createdMessageID && !branchCutAfterMessageID && !kept?.length) return undefined;
  return {
    ...(targetMessageID ? { targetMessageID } : {}),
    ...(createdMessageID ? { createdMessageID } : {}),
    ...(branchCutAfterMessageID ? { branchCutAfterMessageID } : {}),
    ...(kept ? { keptMessageIDs: kept } : {}),
  };
}

/**
 * The messages on the active branch, in stored order. `excluded` drops
 * messages a rewind removed that the session record does not know about.
 */
export function selectActiveBranch<T>(
  messages: readonly T[],
  revert: ZcodeRevert | undefined,
  idOf: (message: T) => string | undefined,
  excluded?: ReadonlySet<string>,
): T[] {
  const keep = (list: readonly T[]) => (excluded ? list.filter((message) => !excluded.has(idOf(message) ?? "")) : [...list]);
  if (!revert?.targetMessageID) return keep(messages);
  const byId = new Map(messages.map((message) => [idOf(message), message] as const));
  const target = messages.findIndex((message) => idOf(message) === revert.targetMessageID);
  const kept = revert.keptMessageIDs
    ? revert.keptMessageIDs.flatMap((id) => byId.get(id) ?? [])
    : target >= 0 ? messages.slice(0, target) : [...messages];
  // Messages persisted since the rewind follow the cut (or the rewind's own
  // notice) and belong to the new branch.
  const created = revert.createdMessageID
    ? messages.findIndex((message) => idOf(message) === revert.createdMessageID)
    : -1;
  const withTail = () => (revert.createdMessageID && created >= 0 ? [...kept, ...messages.slice(created)] : kept);
  if (revert.branchCutAfterMessageID) {
    const cut = messages.findIndex((message) => idOf(message) === revert.branchCutAfterMessageID);
    // The list is the newest messages of the session. A cut missing from it
    // lies before it unless a kept message is in it, so everything listed
    // is newer than the cut and on the active branch.
    if (cut < 0 && kept.length === 0) return keep(messages);
    return keep(cut >= 0 ? [...kept, ...messages.slice(cut + 1)] : kept);
  }
  if (revert.keptMessageIDs) return keep(withTail());
  if (target < 0) return keep(messages);
  return keep(withTail());
}

export function zcodeSessionStorePath(): string {
  return join(homedir(), ".zcode", "cli", "db", "db.sqlite");
}

/**
 * The session's active-branch record from the ZCode session store, read-only.
 * Undefined when the store cannot be read (another platform, a changed
 * schema): the caller then replays every message, as before rewinds existed.
 */
export async function readZcodeRevert(sessionId: string, storePath = zcodeSessionStorePath()): Promise<ZcodeRevert | undefined> {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(storePath, { readOnly: true });
    try {
      return parseZcodeRevert(database.prepare("SELECT revert FROM session WHERE id = ?").get(sessionId)?.revert);
    } finally {
      database.close();
    }
  } catch {
    return undefined;
  }
}
