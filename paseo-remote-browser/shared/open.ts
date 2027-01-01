/*
 * Connecting the remote browser and showing a page in it: shared by the AI tool's `open`
 * command and by the workspace panel.
 */

export type BrowserState = {
  status: string;
  connectionId: string | null;
  targetId?: string | null;
  tabs?: { targetId: string; url?: string; title?: string }[];
  connection?: { mode?: string | null; profile?: string | null; message?: string };
};

/** A helper request: JSON back, or the helper's error thrown. */
export type BrowserJson = (
  path: string,
  method?: "GET" | "POST",
  body?: unknown,
  connectionId?: string | null,
) => Promise<unknown>;
export type BrowserWait = { timeoutMs: number; intervalMs: number };

/** JSON from a helper request, whose error the helper names in its reply. */
export function browserJson(
  request: (path: string, method: "GET" | "POST", body: unknown, connectionId: string | null) => Promise<{ status?: number; json?: unknown }>,
): BrowserJson {
  return async (path, method = "GET", body, connectionId = null) => {
    const output = await request(path, method, body, connectionId);
    if (output.status !== 200 && output.status !== 202) {
      throw new Error((output.json as { error?: string } | undefined)?.error || "浏览器操作未完成");
    }
    return output.json;
  };
}

/** Connection states that no longer change on their own. */
export const SETTLED = new Set(["connected", "failed", "needs_setup", "idle", "disconnected"]);

/** The browser has no live connection, so opening a page connects it first. */
export const needsConnect = (state: BrowserState) => SETTLED.has(state.status) && state.status !== "connected";

/** A tab with nothing in it yet, which opening a url fills instead of opening another. */
const isBlank = (url?: string) => !url || url === "about:blank" || url.startsWith("chrome://newtab");

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Connects `mode` (with `profile`) unless the browser is already connected, waits for it to
 * settle, and shows `url` there: in the tab on screen while it is blank, else in a new tab.
 * Returns the state once the page has left the blank document (or a short wait has passed).
 */
export async function openBrowserPage(
  json: BrowserJson,
  input: {
    mode: string;
    profile?: string | null;
    url?: string;
    /** The state just read, if any. */
    from?: BrowserState;
  },
  wait: BrowserWait,
  signal?: AbortSignal,
): Promise<BrowserState> {
  const state = async () => (await json("/state")) as BrowserState;
  let current = input.from ?? (await state());
  if (needsConnect(current)) {
    // A failed or closed attempt still holds its connection; release it before connecting again.
    if (current.connectionId) await json("/disconnect", "POST", {}, current.connectionId);
    current = (await json("/connect", "POST", { mode: input.mode, ...(input.profile ? { profile: input.profile } : {}) })) as BrowserState;
  }
  const deadline = Date.now() + wait.timeoutMs;
  while (!SETTLED.has(current.status) && Date.now() < deadline) {
    await pause(wait.intervalMs);
    if (signal?.aborted) throw new Error("操作已取消");
    current = await state();
  }
  if (current.status !== "connected") {
    if (SETTLED.has(current.status)) throw new Error(current.connection?.message || "浏览器未能打开");
    return current;
  }
  if (!input.url) return current;
  const shown = current.tabs?.find((tab) => tab.targetId === current.targetId);
  // A browser with no page yet (a new Ego profile shows only its welcome card) gets a new tab.
  const fill = shown && isBlank(shown.url);
  await json(
    "/action",
    "POST",
    fill ? { type: "navigate", url: input.url, targetId: current.targetId } : { type: "new", url: input.url },
    current.connectionId,
  );
  // Report the page once it has left the blank document, so the reply names where it is.
  const until = Date.now() + Math.min(wait.timeoutMs, 10_000);
  do {
    current = await state();
    if (!isBlank(current.tabs?.find((tab) => tab.targetId === current.targetId)?.url)) break;
    await pause(wait.intervalMs);
  } while (Date.now() < until && !signal?.aborted);
  return current;
}
