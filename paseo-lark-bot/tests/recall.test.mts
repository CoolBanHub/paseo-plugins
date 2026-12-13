import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRecallWatcher, type RecallLedgerTarget, type RecallTarget } from "../server/recall.ts";

interface FakeTimers {
  schedule: (callback: () => void, delayMs: number) => { clear: () => void };
  /** Pending (callback, delay) pairs, oldest first. */
  pending: Array<{ callback: () => void; delayMs: number; cleared: boolean }>;
}

function fakeTimers(): FakeTimers {
  const pending: FakeTimers["pending"] = [];
  return {
    pending,
    schedule: (callback, delayMs) => {
      const entry = { callback, delayMs, cleared: false };
      pending.push(entry);
      return {
        clear: () => {
          entry.cleared = true;
        },
      };
    },
  };
}

interface Harness {
  watcher: ReturnType<typeof createRecallWatcher>;
  reads: string[];
  lists: Array<{ chatId: string; sinceMs: number; maxPages: number | undefined }>;
  recalled: RecallTarget[];
  /** Message ids readMessage answers `deleted: true` for. */
  deleted: Set<string>;
  /** Message ids readMessage throws for. */
  unreadable: Set<string>;
  /** Per chat, what the history listing answers; a missing chat rejects. */
  history: Map<string, Array<{ messageId: string; deleted: boolean }>>;
}

function makeHarness(options: {
  turnTargets?: () => RecallTarget[];
  ledgerTargets?: () => RecallLedgerTarget[];
  cliPath?: () => string | null;
  onRecalled?: (target: RecallTarget) => Promise<void>;
  slowIntervalMs?: number;
  recallWindowMs?: number;
  maxAttempts?: number;
  now?: () => number;
}): Harness {
  const reads: string[] = [];
  const lists: Harness["lists"] = [];
  const recalled: RecallTarget[] = [];
  const deleted = new Set<string>();
  const unreadable = new Set<string>();
  const history = new Map<string, Array<{ messageId: string; deleted: boolean }>>();
  const watcher = createRecallWatcher({
    cliPath: options.cliPath ?? (() => "/fake/lark-cli"),
    turnTargets: options.turnTargets ?? (() => []),
    ledgerTargets: options.ledgerTargets ?? (() => []),
    onRecalled: options.onRecalled ?? (async (target) => {
      recalled.push(target);
    }),
    readMessage: async (_cliPath, messageId) => {
      reads.push(messageId);
      if (unreadable.has(messageId)) throw new Error("99992354 Invalid ids: [" + messageId + "]");
      return deleted.has(messageId);
    },
    listChatMessages: async (_cliPath, chatId, sinceMs, maxPages) => {
      lists.push({ chatId, sinceMs, maxPages });
      const listed = history.get(chatId);
      if (!listed) throw new Error("permission denied");
      return listed;
    },
    slowIntervalMs: options.slowIntervalMs ?? 60_000,
    recallWindowMs: options.recallWindowMs ?? 24 * 60 * 60_000,
    maxAttempts: options.maxAttempts,
    now: options.now,
  });
  return { watcher, reads, lists, recalled, deleted, unreadable, history };
}

describe("createRecallWatcher", () => {
  it("reads the trigger messages each tick and reports a recalled one", async () => {
    const targets: RecallTarget[] = [
      { messageId: "om_1", chatId: "oc_a" },
      { messageId: "om_2", chatId: "oc_a" },
      { messageId: "om_3", chatId: "oc_b" },
    ];
    const h = makeHarness({ turnTargets: () => targets });
    h.deleted.add("om_2");

    assert.equal(await h.watcher.tick(), 1);
    assert.deepEqual(h.recalled, [{ messageId: "om_2", chatId: "oc_a" }]);
    assert.deepEqual([...h.reads].sort(), ["om_1", "om_2", "om_3"]);
    assert.deepEqual(h.lists, [], "turn triggers are not read through the chat history");
  });

  it("reports a recall only once, while the handler keeps succeeding", async () => {
    let targets: RecallTarget[] = [{ messageId: "om_1", chatId: "oc_a" }];
    const h = makeHarness({ turnTargets: () => targets });
    h.deleted.add("om_1");

    assert.equal(await h.watcher.tick(), 1);
    // The dispatcher dropped the turn, so nothing is left to read for that message.
    targets = [];
    assert.equal(await h.watcher.tick(), 0);
    assert.equal(h.reads.length, 1);
  });

  it("reads a trigger shared by two turns once per tick", async () => {
    const h = makeHarness({
      turnTargets: () => [
        { messageId: "om_1", chatId: "oc_a" },
        { messageId: "om_1", chatId: "oc_a" },
      ],
    });
    h.deleted.add("om_1");
    assert.equal(await h.watcher.tick(), 1);
    assert.deepEqual(h.reads, ["om_1"]);
  });

  it("never takes a message it cannot read for a recalled one", async () => {
    const h = makeHarness({
      turnTargets: () => [
        { messageId: "om_null", chatId: "oc_a" },
        { messageId: "om_throws", chatId: "oc_a" },
      ],
    });
    // A chat the bot lost access to answers the same "not found" as a recall
    // would: guessing here would empty that chat's ledger.
    h.unreadable.add("om_throws");
    assert.equal(await h.watcher.tick(), 0);
    assert.deepEqual(h.recalled, []);
  });

  it("reads the ledger roots through one history request per chat", async () => {
    const at = 1_700_000_000_000;
    const h = makeHarness({
      ledgerTargets: () => [
        { messageId: "om_1", chatId: "oc_a", registeredAt: at },
        { messageId: "om_2", chatId: "oc_a", registeredAt: at + 5 * 60_000 },
        { messageId: "om_3", chatId: "oc_b", registeredAt: at + 60_000 },
      ],
      onRecalled: async (target) => {
        h.recalled.push(target);
      },
      now: () => at + 60 * 60_000,
    });
    h.history.set("oc_a", [
      { messageId: "om_1", deleted: true },
      { messageId: "om_2", deleted: false },
    ]);
    h.history.set("oc_b", [{ messageId: "om_3", deleted: true }]);

    assert.equal(await h.watcher.tick(), 2);
    assert.deepEqual(h.recalled, [
      { messageId: "om_1", chatId: "oc_a" },
      { messageId: "om_3", chatId: "oc_b" },
    ]);
    assert.deepEqual(h.reads, [], "listed roots are not read again one by one");
    assert.deepEqual(
      h.lists.map((list) => [list.chatId, list.sinceMs, list.maxPages]),
      [
        ["oc_a", at - 60_000, 3],
        ["oc_b", at, 3],
      ],
      "each chat is listed from just before its oldest watched root",
    );
  });

  it("leaves the ledger lane alone until its interval has passed", async () => {
    let now = 1_700_000_000_000;
    const h = makeHarness({
      ledgerTargets: () => [{ messageId: "om_1", chatId: "oc_a", registeredAt: now }],
      onRecalled: async () => undefined,
      slowIntervalMs: 60_000,
      now: () => now,
    });
    h.history.set("oc_a", [{ messageId: "om_1", deleted: false }]);
    assert.equal(await h.watcher.tick(), 0);
    assert.equal(h.lists.length, 1);
    now += 59_000;
    assert.equal(await h.watcher.tick(), 0);
    assert.equal(h.lists.length, 1);
    now += 2_000;
    assert.equal(await h.watcher.tick(), 0);
    assert.equal(h.lists.length, 2);
  });

  it("watches a ledger root for one recall window after its record", async () => {
    const now = 1_700_000_000_000;
    const h = makeHarness({
      ledgerTargets: () => [
        { messageId: "om_fresh", chatId: "oc_a", registeredAt: now - 60_000 },
        // Feishu does not let a sender recall a day-old message.
        { messageId: "om_old", chatId: "oc_b", registeredAt: now - 25 * 60 * 60_000 },
      ],
      onRecalled: async () => undefined,
      now: () => now,
    });
    h.history.set("oc_a", []);
    assert.equal(await h.watcher.tick(), 0);
    assert.deepEqual(
      h.lists.map((list) => list.chatId),
      ["oc_a"],
    );
  });

  it("reads a root on its own when the history pages did not reach it", async () => {
    const at = 1_700_000_000_000;
    const h = makeHarness({
      ledgerTargets: () => [{ messageId: "om_buried", chatId: "oc_a", registeredAt: at }],
      now: () => at + 60_000,
    });
    h.history.set("oc_a", [{ messageId: "om_other", deleted: false }]);
    h.deleted.add("om_buried");

    assert.equal(await h.watcher.tick(), 1);
    assert.deepEqual(h.reads, ["om_buried"]);
    assert.deepEqual(h.recalled, [{ messageId: "om_buried", chatId: "oc_a" }]);
  });

  it("waits for the next tick when the history itself cannot be read", async () => {
    const at = 1_700_000_000_000;
    const h = makeHarness({
      ledgerTargets: () => [
        { messageId: "om_1", chatId: "oc_a", registeredAt: at },
        { messageId: "om_2", chatId: "oc_a", registeredAt: at },
      ],
      onRecalled: async () => undefined,
      now: () => at + 60_000,
    });
    // No history for oc_a: the listing rejects.
    assert.equal(await h.watcher.tick(), 0);
    assert.deepEqual(h.reads, [], "a failed listing does not turn into one request per root");
  });

  it("handles a message that is both a trigger and a ledger root once per tick", async () => {
    const at = 1_700_000_000_000;
    const h = makeHarness({
      turnTargets: () => [{ messageId: "om_1", chatId: "oc_a" }],
      ledgerTargets: () => [{ messageId: "om_1", chatId: "oc_a", registeredAt: at }],
      now: () => at + 60_000,
    });
    h.deleted.add("om_1");
    h.history.set("oc_a", [{ messageId: "om_1", deleted: true }]);
    assert.equal(await h.watcher.tick(), 1);
    assert.equal(h.recalled.length, 1);
  });

  it("retries a failed handler on later ticks and gives up after maxAttempts", async () => {
    const handed: string[] = [];
    let targets: RecallTarget[] = [{ messageId: "om_1", chatId: "oc_a" }];
    const h = makeHarness({
      turnTargets: () => targets,
      onRecalled: async (target) => {
        handed.push(target.messageId);
        throw new Error("Base delete failed");
      },
      maxAttempts: 3,
    });
    h.deleted.add("om_1");
    assert.equal(await h.watcher.tick(), 0);
    // The turn the message started is already gone, so nothing reads it again.
    targets = [];
    assert.equal(await h.watcher.tick(), 0);
    assert.equal(await h.watcher.tick(), 0);
    // Given up: the recall is not handed over anymore.
    assert.equal(await h.watcher.tick(), 0);
    assert.deepEqual(handed, ["om_1", "om_1", "om_1"]);
  });

  it("clears the retry count once a retried handler succeeds", async () => {
    let fail = true;
    const seen: string[] = [];
    const h = makeHarness({
      turnTargets: () => [{ messageId: "om_1", chatId: "oc_a" }],
      onRecalled: async (target) => {
        seen.push(target.messageId);
        if (fail) throw new Error("transient");
      },
      maxAttempts: 2,
    });
    h.deleted.add("om_1");
    assert.equal(await h.watcher.tick(), 0);
    fail = false;
    assert.equal(await h.watcher.tick(), 1);
    assert.deepEqual(seen, ["om_1", "om_1"]);
  });

  it("makes no request without a cli path or without anything to watch", async () => {
    const idle = makeHarness({});
    assert.equal(await idle.watcher.tick(), 0);
    assert.deepEqual(idle.reads, []);
    assert.deepEqual(idle.lists, []);

    const paused = makeHarness({
      cliPath: () => null,
      turnTargets: () => [{ messageId: "om_1", chatId: "oc_a" }],
      ledgerTargets: () => [{ messageId: "om_2", chatId: "oc_a", registeredAt: 1_700_000_000_000 }],
      now: () => 1_700_000_000_000,
    });
    assert.equal(await paused.watcher.tick(), 0);
    assert.deepEqual(paused.reads, []);
    assert.deepEqual(paused.lists, []);
  });

  it("ticks fast while a turn is watched and slowly otherwise", async () => {
    const timers = fakeTimers();
    let turns: RecallTarget[] = [];
    const watcher = createRecallWatcher({
      cliPath: () => "/fake/lark-cli",
      turnTargets: () => turns,
      ledgerTargets: () => [],
      onRecalled: async () => undefined,
      readMessage: async () => false,
      listChatMessages: async () => [],
      fastIntervalMs: 1_000,
      slowIntervalMs: 60_000,
      schedule: timers.schedule,
    });

    watcher.start();
    assert.equal(timers.pending.length, 1);
    assert.equal(timers.pending[0]!.delayMs, 60_000, "idle ticks only look for something to watch");

    // A turn is queued while the slow timer is pending: re-plan to the fast lane.
    turns = [{ messageId: "om_1", chatId: "oc_a" }];
    watcher.wake();
    assert.equal(timers.pending.length, 2);
    assert.equal(timers.pending[0]!.cleared, true);
    assert.equal(timers.pending[1]!.delayMs, 1_000);

    watcher.stop();
    assert.equal(timers.pending.length, 2, "stopping clears the pending timer, it adds none");
    assert.equal(timers.pending[1]!.cleared, true);

    // A late timer firing after stop must not restart the loop.
    const late = timers.pending[1]!;
    late.callback();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timers.pending.length, 2);
  });

  /** A watcher on the default intervals with a hand-set clock; `next()` is the pending delay. */
  function pacedWatcher() {
    const timers = fakeTimers();
    let now = 1_700_000_000_000;
    let turns: RecallTarget[] = [];
    const reads: string[] = [];
    const watcher = createRecallWatcher({
      cliPath: () => "/fake/lark-cli",
      turnTargets: () => turns,
      ledgerTargets: () => [],
      onRecalled: async () => undefined,
      readMessage: async (_cliPath, messageId) => {
        reads.push(messageId);
        return false;
      },
      listChatMessages: async () => [],
      schedule: timers.schedule,
      now: () => now,
    });
    return {
      watcher,
      reads,
      advance: (ms: number) => {
        now += ms;
      },
      watch: (targets: RecallTarget[]) => {
        turns = targets;
        watcher.wake();
      },
      /** Delay of the one timer that is still armed. */
      next: (): number | undefined => timers.pending.filter((entry) => !entry.cleared).at(-1)?.delayMs,
      stop: () => watcher.stop(),
    };
  }

  it("reads a trigger every few seconds while it is fresh, then every fast interval", async () => {
    const h = pacedWatcher();
    h.watcher.start();
    assert.equal(h.next(), 60_000, "idle: only look for something to watch");

    h.watch([{ messageId: "om_1", chatId: "oc_a" }]);
    assert.equal(h.next(), 2_000, "a just-queued trigger is read within seconds, not a quarter of a minute");
    h.advance(2_000);
    await h.watcher.tick();
    assert.equal(h.next(), 2_000);

    // One minute after the watch first saw it, a still-running turn is no
    // longer read twenty times a minute.
    h.advance(57_999);
    await h.watcher.tick();
    assert.equal(h.next(), 2_000, "still inside the fresh window");
    h.advance(1_000);
    await h.watcher.tick();
    assert.equal(h.next(), 15_000, "past the fresh window: the fast interval takes over");
    assert.deepEqual(h.reads, ["om_1", "om_1", "om_1"], "one read per tick, the interval is what changed");
    h.stop();
  });

  it("keeps the tight loop while a newer trigger is fresh next to an older one", async () => {
    const h = pacedWatcher();
    h.watcher.start();
    h.watch([{ messageId: "om_old", chatId: "oc_a" }]);
    h.advance(50_000);
    await h.watcher.tick();
    assert.equal(h.next(), 2_000);

    h.watch([
      { messageId: "om_old", chatId: "oc_a" },
      { messageId: "om_new", chatId: "oc_b" },
    ]);
    assert.equal(h.next(), 2_000, "the new trigger starts a fresh window of its own");
    h.advance(12_000);
    await h.watcher.tick();
    assert.equal(h.next(), 2_000, "om_new is 12s old even though om_old is past a minute");

    h.advance(48_000);
    await h.watcher.tick();
    assert.equal(h.next(), 15_000, "nothing fresh is left");
    assert.deepEqual(h.reads.at(-1), "om_new");
    h.stop();
  });

  it("starts a fresh window again for a trigger that comes back after no turn owned it", async () => {
    const h = pacedWatcher();
    h.watcher.start();
    h.watch([{ messageId: "om_1", chatId: "oc_a" }]);
    h.advance(59_000);
    await h.watcher.tick();

    // The turn ended; the message is not read at all until a turn owns it again.
    h.watch([]);
    await h.watcher.tick();
    assert.equal(h.next(), 60_000);
    h.advance(5_000);
    h.watch([{ messageId: "om_1", chatId: "oc_a" }]);
    assert.equal(h.next(), 2_000, "not still dated from its first appearance a minute ago");
    h.stop();
  });

  it("runs one tick at a time", async () => {
    let release: () => void = () => undefined;
    const reads: string[] = [];
    const watcher = createRecallWatcher({
      cliPath: () => "/fake/lark-cli",
      turnTargets: () => [{ messageId: "om_1", chatId: "oc_a" }],
      ledgerTargets: () => [],
      onRecalled: async () => undefined,
      readMessage: async (_cliPath, messageId) => {
        reads.push(messageId);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return false;
      },
      listChatMessages: async () => [],
    });
    const first = watcher.tick();
    const second = watcher.tick();
    assert.equal(first, second, "a tick during a tick joins it instead of stacking");
    release();
    assert.equal(await first, 0);
    assert.deepEqual(reads, ["om_1"]);
  });
});
