/**
 * Saves a change the page shows at once, before it is stored: one save at a
 * time, and no change dropped.
 *
 * A switch moves when it is pressed, and what it asks for is saved right
 * away. A change that comes in while an earlier save is still running waits
 * for it instead of going out beside it, so what is stored ends as the last
 * change made. It replaces the one waiting, and goes out as one save: so a
 * change that builds on an earlier one (a second switch on the same list) is
 * asked for as a function of that earlier one, which it is given while that
 * is still to be stored.
 *
 * A change is never null itself: to `ask`'s function, null is what "nothing
 * is asked for yet" looks like, and a change that is null is taken for it and
 * dropped. A change that stands for "none of the above" is wrapped, `{ value:
 * null }`.
 *
 * `settled` hears of a save only when nothing newer was asked while it ran.
 * Its reply is then the truth for what the page shows. A reply that arrived
 * while a newer change was being made is left alone: applied, it would move
 * the page back for a moment. The next save brings the truth. A failed save
 * is reported the same way, so the page goes back to what is really stored
 * only when nothing newer is on its way.
 */
export type Settled<Saved> = { ok: true; value: Saved } | { ok: false; error: string };

export interface ImmediateSave<Change> {
  /**
   * Asks for a change. A function is called with the change asked for last
   * that is not stored yet, or null when there is none, so the new change can
   * be made on top of the one it follows.
   */
  ask(change: Change | ((latest: Change | null) => Change)): void;
}

export function createImmediateSave<Change, Saved>({
  save,
  settled,
}: {
  /** Stores a change, and resolves to what is stored afterwards. */
  save(change: Change): Promise<Saved>;
  /** How a save came out, for the one after which nothing newer was asked. */
  settled(outcome: Settled<Saved>, change: Change): void;
}): ImmediateSave<Change> {
  /** The change asked for last that is not stored, and settled, yet. */
  let latest: Change | null = null;
  let running = false;
  const run = async (): Promise<void> => {
    running = true;
    try {
      while (latest !== null) {
        const change = latest;
        const outcome = await save(change).then(
          (value): Settled<Saved> => ({ ok: true, value }),
          (error: unknown): Settled<Saved> => ({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        );
        // Still the latest: its reply is the page's truth. Otherwise a newer change is waiting to go out on top of it.
        if (latest === change) {
          latest = null;
          settled(outcome, change);
        }
      }
    } finally {
      running = false;
      // Should `settled` have thrown, a change that came in meanwhile is still saved.
      if (latest !== null) void run();
    }
  };
  return {
    ask(asked) {
      const update = asked as Change | ((latest: Change | null) => Change);
      latest = typeof update === "function" ? (update as (latest: Change | null) => Change)(latest) : update;
      if (!running) void run();
    },
  };
}
