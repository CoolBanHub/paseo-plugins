import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { larkBotSettingsRpc, type BotValues } from "../shared/settings.ts";
import { createSaveQueue, errorMessage, normalize, readValues, type Outcome } from "./store.ts";

/**
 * What the first read came to. A failed read is not "no settings" — the page
 * cannot edit anything until a retry succeeds — so the failure stays on
 * screen with the way back.
 */
export type LoadState = "loading" | "ready" | { failed: string };

export interface BotSettings {
  /** The settings as the page shows them: the server's, plus whatever was just changed on the page. Null until the first read. */
  values: BotValues | null;
  /** The same between renders, for a handler that must not read a copy from when it was drawn. */
  current(): BotValues | null;
  load: LoadState;
  /** Starts the first read over, after it failed. */
  retry(): void;
  /** Puts what the server holds on the page, in place of whatever is shown. */
  reread(): Promise<Outcome>;
  /**
   * Puts a change on the page at once and saves it. `build` runs on the
   * settings as they are shown right now, so a change made while an earlier
   * save is still out is made on top of that one, not beside it.
   */
  commit(build: (latest: BotValues) => BotValues, said?: string): Promise<Outcome>;
}

/**
 * The plugin's settings and the saves to them. Nothing on the page is a draft:
 * a switch moves when it is pressed and its save follows, saves go out one at
 * a time, and each carries the page's latest, so changes made one after the
 * other all arrive.
 */
export function useBotSettings(): BotSettings {
  const readRpc = useRpc(larkBotSettingsRpc.read);
  const writeRpc = useRpc(larkBotSettingsRpc.write);
  const toast = useToast();
  const [values, setValues] = useState<BotValues | null>(null);
  /** The same settings between renders too: saves start from handlers and from the end of other saves. */
  const shown = useRef<BotValues | null>(null);
  const [load, setLoad] = useState<LoadState>("loading");
  /** What the last read or save came back with; the server answers `conflict` to a save on an older one. */
  const revision = useRef<string | null>(null);
  /**
   * How many changes have been made on the page. A save's answer is put on
   * the page only while the count is what it was when that save went out:
   * otherwise something newer is shown, and the next save carries it.
   */
  const edits = useRef(0);
  /** Saves wait here for the one before, so each goes out with the revision that one came back with. */
  const [queue] = useState(createSaveQueue);

  const show = useCallback((next: BotValues) => {
    shown.current = next;
    setValues(next);
  }, []);

  const reread = useCallback(async (): Promise<Outcome> => {
    try {
      const result = await readRpc({});
      if (result.status !== "ready") return { ok: false, error: `已保存的设置无效：${result.error}` };
      const read = readValues(result.values);
      if ("error" in read) return { ok: false, error: read.error };
      revision.current = result.revision;
      // Whatever was on the page gives way to the server's copy.
      edits.current += 1;
      show(read.values);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }, [readRpc, show]);

  useEffect(() => {
    void reread().then((outcome) => setLoad(outcome.ok ? "ready" : { failed: outcome.error }));
  }, [reread]);

  const retry = useCallback(() => {
    setLoad("loading");
    void reread().then((outcome) => setLoad(outcome.ok ? "ready" : { failed: outcome.error }));
  }, [reread]);

  const commit = useCallback(
    (build: (latest: BotValues) => BotValues, said?: string): Promise<Outcome> => {
      const latest = shown.current;
      if (!latest) return Promise.resolve({ ok: false, error: "设置还没有读出来，稍后再试" });
      edits.current += 1;
      show(build(latest));
      // A save made while this one is out waits for it; one that fails ends the saves waiting behind it.
      return queue.add(async (): Promise<Outcome> => {
        const sent = edits.current;
        // Says what went wrong and puts the page back on the server's copy.
        const fail = async (error: string): Promise<Outcome> => {
          toast.error(error);
          await reread();
          // The saves queued behind this one are dropped by the queue; a change made from here on is a new attempt.
          queue.startOver();
          return { ok: false, error };
        };
        try {
          const result = await writeRpc({ revision: revision.current ?? "", values: normalize(shown.current ?? latest) });
          if (result.status === "saved") {
            revision.current = result.revision;
            const read = readValues(result.values);
            if ("values" in read && edits.current === sent) show(read.values);
            if (said) toast.show(said);
            return { ok: true };
          }
          return fail(
            result.status === "conflict"
              ? "设置已被其他端修改，已重新加载，请再次操作"
              : `保存失败：${result.error}`,
          );
        } catch (err) {
          return fail(`保存失败：${errorMessage(err)}`);
        }
      });
    },
    [queue, reread, show, toast, writeRpc],
  );

  return {
    values,
    current: () => shown.current,
    load,
    retry,
    reread,
    commit,
  };
}
