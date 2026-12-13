import { listChatMessageStates, readMessageDeleted } from "./lark.ts";

/**
 * Notices recalled messages and hands them to the dispatcher.
 *
 * lark-cli has no `im.message.recalled_v1` event (not up to 1.0.100), so the
 * plugin cannot be pushed a recall: it has to read the messages it cares
 * about and look for `deleted: true`. Two lanes keep that cheap:
 *
 * - Trigger messages of queued/running turns, read one by one every fast
 *   interval. They are few and short-lived, and an interrupted turn saves the
 *   most work, so they get the tight loop.
 * - Roots of open ledger records, read through the chat history every slow
 *   interval: one request per chat covers every root, since the history is
 *   the one listing that still shows recalled messages. A root is watched for
 *   one recall window after its record was registered — Feishu only lets a
 *   sender recall within 24 hours of sending.
 *
 * A trigger is read at a tight interval while it is fresh — the first minute
 * after the watch first sees it. That is when a sender who regrets a message
 * recalls it, and a queued message dropped within seconds is what makes the
 * recall look like it took effect. Afterwards it settles on the fast interval,
 * so a turn that runs for an hour is not read twenty times a minute throughout.
 *
 * With nothing to watch no request is made at all.
 */

/** A message whose recall the watcher has to notice. */
export interface RecallTarget {
  messageId: string;
  chatId: string;
}

/** An open ledger root, with the time its record was registered. */
export interface RecallLedgerTarget extends RecallTarget {
  registeredAt: number;
}

export interface RecallWatcherOptions {
  /** lark-cli path; null pauses both lanes (no binding, plugin disabled). */
  cliPath: () => string | null;
  /** Trigger messages of queued/running turns, re-read on every tick. */
  turnTargets: () => RecallTarget[];
  /** Roots of open ledger records, re-read on every slow tick. */
  ledgerTargets: () => RecallLedgerTarget[];
  /** Called once per recalled message; a rejection keeps the target for a retry. */
  onRecalled: (target: RecallTarget) => Promise<void>;
  /** Injectable readers for tests; default to lark.ts. */
  readMessage?: typeof readMessageDeleted;
  listChatMessages?: typeof listChatMessageStates;
  /** Trigger-message interval once a trigger is no longer fresh (default 15s). */
  fastIntervalMs?: number;
  /**
   * Trigger-message interval while a trigger is fresh (default 2s; never
   * slower than `fastIntervalMs`).
   */
  freshIntervalMs?: number;
  /** How long a trigger stays fresh after the watch first sees it (default 60s). */
  freshWindowMs?: number;
  /** Ledger interval (default 60s). */
  slowIntervalMs?: number;
  /** How long after registration a ledger root stays watched (default 24h). */
  recallWindowMs?: number;
  /** Handler attempts per recalled message before it is given up (default 5). */
  maxAttempts?: number;
  /** Injectable timer creator for tests. */
  schedule?: (callback: () => void, delayMs: number) => { clear: () => void };
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
}

export interface RecallWatcher {
  start(): void;
  stop(): void;
  /** Re-plan after a turn was queued, so a slow loop turns fast right away. */
  wake(): void;
  /** Read every lane that is due; resolves to the number of recalled messages handled. */
  tick(): Promise<number>;
}

const DEFAULT_FAST_INTERVAL_MS = 15_000;
/** A fresh trigger is read this often, so a recall right after sending shows within seconds. */
const DEFAULT_FRESH_INTERVAL_MS = 2_000;
const DEFAULT_FRESH_WINDOW_MS = 60_000;
const DEFAULT_SLOW_INTERVAL_MS = 60_000;
/** Feishu lets a sender recall a message for 24 hours after sending it. */
const DEFAULT_RECALL_WINDOW_MS = 24 * 60 * 60_000;
/** Pages of 50 top-level messages read per chat and slow tick. */
const LIST_PAGES = 3;
/** Slack before the oldest watched root, so the history starts before it. */
const LIST_MARGIN_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 5;
/** Single-message reads in flight at once. */
const READ_CONCURRENCY = 4;
/** Bound of the per-message bookkeeping sets. */
const MAX_REMEMBERED = 500;

export function createRecallWatcher(options: RecallWatcherOptions): RecallWatcher {
  const readMessage = options.readMessage ?? readMessageDeleted;
  const listChatMessages = options.listChatMessages ?? listChatMessageStates;
  const schedule =
    options.schedule ??
    ((callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return { clear: () => clearTimeout(timer) };
    });
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const fastIntervalMs = options.fastIntervalMs ?? DEFAULT_FAST_INTERVAL_MS;
  const freshIntervalMs = Math.min(
    options.freshIntervalMs ?? DEFAULT_FRESH_INTERVAL_MS,
    fastIntervalMs,
  );
  const freshWindowMs = options.freshWindowMs ?? DEFAULT_FRESH_WINDOW_MS;
  const slowIntervalMs = options.slowIntervalMs ?? DEFAULT_SLOW_INTERVAL_MS;
  const recallWindowMs = options.recallWindowMs ?? DEFAULT_RECALL_WINDOW_MS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  /** Handler attempts already spent on a message whose handling failed. */
  const attempts = new Map<string, number>();
  /** Recalled messages whose handling failed; retried by every tick. */
  const pending = new Map<string, RecallTarget>();
  const givenUp = new Set<string>();
  /** Unreadable messages already logged, so a missing scope logs once. */
  const warned = new Set<string>();
  /** Chats whose history could not be read, logged once each. */
  const warnedChats = new Set<string>();
  /** When the watch first saw each trigger message a turn still owns. */
  const firstSeen = new Map<string, number>();
  let timer: { clear: () => void } | null = null;
  let stopped = true;
  let lastSlowAt = 0;
  let ticking: Promise<number> | null = null;

  function remember(set: Set<string>, key: string): void {
    set.add(key);
    while (set.size > MAX_REMEMBERED) {
      const oldest = set.values().next().value;
      if (!oldest) break;
      set.delete(oldest);
    }
  }

  function errorDetail(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * True only on an explicit `deleted: true`. A message that cannot be read
   * is not a recall: a chat the bot lost access to must not empty its ledger.
   */
  async function isRecalled(cliPath: string, messageId: string): Promise<boolean> {
    try {
      const deleted = await readMessage(cliPath, messageId);
      if (deleted !== null) return deleted;
      if (!warned.has(messageId)) {
        remember(warned, messageId);
        log(`读不到消息 ${messageId} 的状态，无法判断是否撤回`);
      }
    } catch (error) {
      if (!warned.has(messageId)) {
        remember(warned, messageId);
        log("读取消息撤回状态失败", `${messageId}: ${errorDetail(error)}`);
      }
    }
    return false;
  }

  async function report(target: RecallTarget, reported: Set<string>): Promise<number> {
    if (reported.has(target.messageId) || givenUp.has(target.messageId)) return 0;
    reported.add(target.messageId);
    const attempt = (attempts.get(target.messageId) ?? 0) + 1;
    try {
      await options.onRecalled({ messageId: target.messageId, chatId: target.chatId });
      attempts.delete(target.messageId);
      pending.delete(target.messageId);
      return 1;
    } catch (error) {
      attempts.set(target.messageId, attempt);
      if (attempt >= maxAttempts) {
        remember(givenUp, target.messageId);
        pending.delete(target.messageId);
        log(`处理消息撤回失败（已尝试 ${attempt} 次，放弃）：${target.messageId}`, errorDetail(error));
      } else {
        // Kept here, not left to the lanes: the turn it started may already
        // be gone, so nothing would read the message a second time.
        pending.set(target.messageId, { messageId: target.messageId, chatId: target.chatId });
        log(`处理消息撤回失败，稍后重试（${attempt}/${maxAttempts}）：${target.messageId}`, errorDetail(error));
      }
      return 0;
    }
  }

  async function checkTurns(cliPath: string, targets: RecallTarget[], reported: Set<string>): Promise<number> {
    const unique = [...new Map(targets.map((target) => [target.messageId, target])).values()];
    let handled = 0;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < unique.length) {
        const target = unique[next]!;
        next += 1;
        if (await isRecalled(cliPath, target.messageId)) handled += await report(target, reported);
      }
    };
    await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, unique.length) }, () => worker()));
    return handled;
  }

  async function checkLedger(
    cliPath: string,
    targets: RecallLedgerTarget[],
    reported: Set<string>,
  ): Promise<number> {
    const byChat = new Map<string, RecallLedgerTarget[]>();
    for (const target of targets) {
      const chatTargets = byChat.get(target.chatId) ?? [];
      chatTargets.push(target);
      byChat.set(target.chatId, chatTargets);
    }
    let handled = 0;
    for (const [chatId, chatTargets] of byChat) {
      const since = Math.min(...chatTargets.map((target) => target.registeredAt)) - LIST_MARGIN_MS;
      let states: Map<string, boolean>;
      try {
        states = new Map(
          (await listChatMessages(cliPath, chatId, since, LIST_PAGES)).map((state) => [
            state.messageId,
            state.deleted,
          ]),
        );
      } catch (error) {
        // One history read covers every root of the chat; without it there is
        // nothing to compare against, so the chat waits for the next tick
        // rather than falling back to one request per root.
        if (!warnedChats.has(chatId)) {
          remember(warnedChats, chatId);
          log(`读取会话 ${chatId} 的消息列表失败，暂无法发现该群话题的撤回`, errorDetail(error));
        }
        continue;
      }
      for (const target of chatTargets) {
        const listed = states.get(target.messageId);
        // A root beyond the pages read (busy chat) is checked on its own.
        const recalled = listed === undefined ? await isRecalled(cliPath, target.messageId) : listed;
        if (recalled) handled += await report(target, reported);
      }
    }
    return handled;
  }

  async function runTick(): Promise<number> {
    const cliPath = options.cliPath();
    if (!cliPath) return 0;
    const reported = new Set<string>();
    let handled = 0;
    // What an earlier tick found but could not finish goes first.
    for (const target of [...pending.values()]) handled += await report(target, reported);
    // Turns come next: an interrupted one saves the most work, and the same
    // message must not be handed over twice in one tick.
    const turns = options.turnTargets();
    const windowStart = now() - recallWindowMs;
    const roots = options.ledgerTargets().filter((target) => target.registeredAt >= windowStart);
    const slowDue = roots.length > 0 && now() - lastSlowAt >= slowIntervalMs;
    if (turns.length > 0) handled += await checkTurns(cliPath, turns, reported);
    if (slowDue) {
      lastSlowAt = now();
      handled += await checkLedger(cliPath, roots, reported);
    }
    return handled;
  }

  /**
   * Note when each trigger message first appears, so the fresh window starts
   * when the watch learns of the message and not at some fixed tick.
   */
  function noteTurnTargets(): void {
    const at = now();
    const owned = new Set<string>();
    for (const target of options.turnTargets()) {
      owned.add(target.messageId);
      if (!firstSeen.has(target.messageId)) firstSeen.set(target.messageId, at);
    }
    for (const messageId of [...firstSeen.keys()]) {
      if (!owned.has(messageId)) firstSeen.delete(messageId);
    }
  }

  /** True while any watched trigger is still inside its fresh window. */
  function hasFreshTarget(): boolean {
    const at = now();
    for (const seenAt of firstSeen.values()) {
      if (at - seenAt < freshWindowMs) return true;
    }
    return false;
  }

  /** Idle ticks make no request; they only look whether something appeared. */
  function plan(): void {
    if (stopped) return;
    timer?.clear();
    timer = null;
    noteTurnTargets();
    const watching = Boolean(options.cliPath()) && (pending.size > 0 || firstSeen.size > 0);
    const delayMs = !watching
      ? slowIntervalMs
      : hasFreshTarget()
        ? freshIntervalMs
        : fastIntervalMs;
    timer = schedule(() => {
      timer = null;
      void tick();
    }, delayMs);
  }

  function tick(): Promise<number> {
    // One tick at a time, so a slow Base delete cannot stack up with the next.
    if (ticking) return ticking;
    ticking = runTick()
      .catch((error) => log("检查消息撤回失败", errorDetail(error)))
      .then((handled) => handled ?? 0)
      .finally(() => {
        ticking = null;
        plan();
      });
    return ticking;
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      plan();
    },
    stop() {
      stopped = true;
      timer?.clear();
      timer = null;
    },
    wake() {
      plan();
    },
    tick,
  };
}
