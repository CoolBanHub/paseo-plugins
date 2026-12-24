"use strict";

// Token usage of each model request, read from Codex's app-server protocol.
// Paseo runs `codex app-server`, which speaks newline-delimited JSON-RPC on
// its stdio: requests go in on stdin, responses and notifications come out on
// stdout. This reads three kinds of messages and leaves the rest to Paseo:
//
//   - the response to `thread/start` / `thread/resume` / `thread/fork` on
//     stdout, which names the session's thread;
//   - `item/started`, for the time the model's first output item of a
//     response began;
//   - `thread/tokenUsage/updated`, sent as each model response completes,
//     with that response's counts (`last`) beside the thread's running total
//     (`total`).
//
// One record is read per notification whose total moved while a turn of the
// session's thread was running. The same usage is reported again as a thread
// resumes (under the turn that ran last) and at other quiet moments; a
// notification that leaves the total where it was is one of those, not a
// request, and so is one that names another turn than the one running.
//
// Field names differ by protocol version: camelCase (`tokenUsage`,
// `inputTokens`) or snake_case (`token_usage`, `input_tokens`). Both are read.

/** A counter as the server reports it: absent, or a non-negative finite number. */
function count(/** @type {unknown} */ value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The count under either name, when either is there. */
function pick(/** @type {import("./types").StreamMessage} */ source, /** @type {string} */ camel, /** @type {string} */ snake) {
  return count(source[camel]) ?? count(source[snake]);
}

/** The item types the model writes itself; the rest are tools running. */
const MODEL_ITEMS = new Set(["reasoning", "agentMessage", "agent_message"]);

/** Requests whose response names the session's thread. */
const THREAD_REQUESTS = new Set(["thread/start", "thread/resume", "thread/fork"]);

/** The first key of a JSON line when that key is `method`. */
const LEADING_METHOD = /^\{(?:"jsonrpc":"2\.0",)?"method":"([a-z]+\/[a-zA-Z/]+)"/;

/** A response's id, the first thing in the line: a number or a plain string. */
const RESPONSE_ID = /^\{"id":("[^"]*"|[^,}\s]+)/;

/** What a line completes when it completes nothing. */
const NOTHING = /** @type {import("./types").UsageCounts[]} */ ([]);

/**
 * The counts in one usage breakdown, camel or snake, as plain names.
 *
 * @typedef {object} Breakdown
 * @property {number | undefined} input        All input tokens, cached ones included.
 * @property {number | undefined} cached        Of the input, those served from the cache.
 * @property {number | undefined} output
 * @property {number | undefined} reasoning     Of the output, those spent thinking.
 * @property {number | undefined} total
 * @property {number | undefined} cacheWrite
 * @property {string} key                       The same numbers as one string, to tell reports apart.
 */

/**
 * @param {unknown} value
 * @returns {Breakdown | undefined}
 */
function readBreakdown(value) {
  if (!value || typeof value !== "object") return undefined;
  const source = /** @type {import("./types").StreamMessage} */ (value);
  const input = pick(source, "inputTokens", "input_tokens");
  const cached = pick(source, "cachedInputTokens", "cached_input_tokens");
  const output = pick(source, "outputTokens", "output_tokens");
  const reasoning = pick(source, "reasoningOutputTokens", "reasoning_output_tokens");
  const total = pick(source, "totalTokens", "total_tokens");
  const cacheWrite = pick(source, "cacheWriteInputTokens", "cache_write_input_tokens");
  if ([input, cached, output, reasoning, total].every((field) => field === undefined)) {
    return undefined;
  }
  return { input, cached, output, reasoning, total, cacheWrite, key: [input, cached, output, reasoning, total, cacheWrite].join("/") };
}

/** A value read as an id only when it is a non-empty string. */
function idLike(/** @type {unknown} */ value) {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** @param {import("./types").StreamMessage} params @returns {string | undefined} */
function threadOf(params) {
  return idLike(params.threadId) ?? idLike(params.thread_id);
}

/** Whether anything at all was counted. */
function hasTokens(/** @type {import("./types").UsageCounts} */ usage) {
  return [usage.input, usage.cacheRead, usage.cacheWrite, usage.output, usage.reasoning].some(
    (value) => value !== undefined && value > 0,
  );
}

/**
 * A JSON string that starts at `at`, without its quotes; where it ends.
 *
 * @param {string} text
 * @param {number} at
 * @returns {{ value: string, end: number } | undefined}
 */
function readString(text, at) {
  let value = "";
  for (let i = at + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      // Kept as written: a thread id has no escapes, and one that did would not be matched either way.
      value += ch + text[i + 1];
      i += 1;
    } else if (ch === '"') {
      return { value, end: i + 1 };
    } else {
      value += ch;
    }
  }
  return undefined;
}

/** The turn a notification is about: named beside the thread, or in the turn object a turn's beginning carries. */
function turnOf(/** @type {import("./types").StreamMessage} */ params) {
  const named = idLike(params.turnId) ?? idLike(params.turn_id);
  if (named !== undefined) return named;
  const turn = /** @type {import("./types").StreamMessage | undefined} */ (params.turn);
  return turn && typeof turn === "object" ? idLike(turn.id) : undefined;
}

/** The names a thread's id goes by, across protocol versions. */
const THREAD_ID_KEYS = ["id", "thread_id", "threadId"];

/**
 * A thread's own id in the JSON object that starts at `start`: the value of
 * one of its keys, looked for on the object's first level only, so an id
 * nested deeper (an item of the history a resume answers with, which can be
 * megabytes) is not mistaken for it. The object is walked, not parsed: only
 * its brackets and strings are told apart.
 *
 * @param {string} text
 * @param {number} start   The index of the object's `{`.
 * @returns {string | undefined}
 */
function ownId(text, start) {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const str = readString(text, i);
      if (!str) return undefined;
      i = str.end;
      if (depth !== 1) continue;
      let j = i;
      while (text[j] === " " || text[j] === "\t") j += 1;
      // Not followed by a colon: the value of some other key.
      if (text[j] !== ":") continue;
      j += 1;
      while (text[j] === " " || text[j] === "\t") j += 1;
      if (text[j] === '"') {
        const value = readString(text, j);
        if (THREAD_ID_KEYS.includes(str.value) && value) return value.value;
      }
      continue;
    }
    if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) return undefined;
    }
    i += 1;
  }
  return undefined;
}

/**
 * The thread a start or resume response names: the thread object's own id,
 * or, from older servers, `thread_id` at the head of the result.
 *
 * @param {string} response
 * @returns {string | undefined}
 */
function threadIn(response) {
  const direct = /"result":\{\s*"thread_id"\s*:\s*"([^"]{1,128})"/.exec(response.slice(0, 256));
  if (direct) return direct[1];
  const start = response.indexOf('"thread":{');
  return start < 0 ? undefined : ownId(response, start + 9);
}

/** A line's first this many characters, where a turn notification names its thread and its turn. */
const HEAD_CHARS = 4096;

const THREAD_AT_HEAD = /"(?:threadId|thread_id)"\s*:\s*"([^"]{1,128})"/;
const TURN_AT_HEAD = /"(?:turnId|turn_id)"\s*:\s*"([^"]{1,128})"/;

/**
 * What is needed of a turn notification, read without parsing the whole line.
 *
 * @param {string} line
 * @returns {{ method: string, id: string | undefined, turn: string | undefined } | undefined}
 */
function readTurnNote(line) {
  const method = LEADING_METHOD.exec(line)?.[1];
  if (method !== "turn/started" && method !== "turn/completed") return undefined;
  const head = line.slice(0, HEAD_CHARS);
  const id = THREAD_AT_HEAD.exec(head)?.[1];
  const turn = TURN_AT_HEAD.exec(head)?.[1];
  return { method, id, turn };
}

/**
 * Reads usage records out of the app-server's stdio.
 *
 * `stdin(line)` takes a request Paseo wrote; `push(line, at)` a line of
 * stdout without its newline and the time it arrived (epoch ms). Both return
 * the usage records that line completes; only `push` ever does.
 */
function createCodexUsageParser() {
  /** The session's own thread. Unknown until its start or resume is answered. */
  let threadId = /** @type {string | undefined} */ (undefined);
  let turnRunning = false;
  /** The turn that is running, when its beginning named it. */
  let runningTurn = /** @type {string | undefined} */ (undefined);
  /** The totals reported last, whenever that was. */
  let lastTotals = /** @type {string | undefined} */ (undefined);
  /** When the model's first output item of the response in progress began. */
  let firstItem = /** @type {number | undefined} */ (undefined);
  /** Ids of the thread requests Paseo sent and the server has not answered. */
  const openThreadRequests = new Set();

  /** @param {string | undefined} id */
  function isSessionThread(id) {
    if (id === undefined) return true;
    if (threadId === undefined) return true;
    return id === threadId;
  }

  /** @param {string | undefined} id @param {string | undefined} turn */
  function onTurnBegins(id, turn) {
    // A thread no start or resume named is taken to be the session's from its first turn.
    if (threadId === undefined && id !== undefined) threadId = id;
    turnRunning = true;
    runningTurn = turn;
    // What the model began to write before this turn times no response of it.
    firstItem = undefined;
  }

  /** @param {string} line @returns {import("./types").UsageCounts[]} */
  function onStdin(line) {
    if (line.length > 2 * 1024 * 1024 || !line.includes('"method":"thread/')) return NOTHING;
    let request;
    try {
      request = /** @type {import("./types").StreamMessage} */ (JSON.parse(line));
    } catch {
      return NOTHING;
    }
    if (!request || typeof request !== "object") return NOTHING;
    if (!THREAD_REQUESTS.has(/** @type {string} */ (request.method))) return NOTHING;
    if (request.id !== undefined && request.id !== null) openThreadRequests.add(String(request.id));
    return NOTHING;
  }

  /**
   * @param {import("./types").StreamMessage} message
   * @param {number} at
   * @returns {import("./types").UsageCounts[]}
   */
  function onNotification(message, at) {
    const method = /** @type {string} */ (message.method);
    const rawParams = message.params;
    const params = /** @type {import("./types").StreamMessage} */ (rawParams && typeof rawParams === "object" ? rawParams : {});
    if (method === "turn/started" || method === "turn/completed") {
      const id = threadOf(params);
      if (!isSessionThread(id)) return NOTHING;
      if (method === "turn/started") {
        onTurnBegins(id, turnOf(params));
      } else {
        turnRunning = false;
      }
      return NOTHING;
    }
    if (method === "item/started") {
      if (!isSessionThread(threadOf(params))) return NOTHING;
      const item = /** @type {import("./types").StreamMessage} */ (params.item);
      if (!item || !MODEL_ITEMS.has(/** @type {string} */ (item.type))) return NOTHING;
      const startedAt = count(params.startedAtMs);
      if (startedAt === undefined) return NOTHING;
      if (firstItem === undefined || startedAt < firstItem) firstItem = startedAt;
      return NOTHING;
    }
    if (method === "thread/tokenUsage/updated") {
      const id = threadOf(params);
      if (!isSessionThread(id)) return NOTHING;
      if (threadId === undefined && id !== undefined) threadId = id;
      const usage = /** @type {import("./types").StreamMessage} */ (params.tokenUsage ?? params.token_usage);
      const total = readBreakdown(usage && usage.total);
      const last = readBreakdown(usage && usage.last);
      if (!total && !last) return NOTHING;
      const totals = total ? total.key : `last:${last && last.key}`;
      const moved = totals !== lastTotals;
      lastTotals = totals;
      // Generation runs from the model's first output item to the response completing.
      const decodeMs = firstItem !== undefined && at > firstItem ? at - firstItem : undefined;
      firstItem = undefined;
      if (!turnRunning || !moved || !last) return NOTHING;
      // A report under another turn's name is the thread's past told again, not the response in hand.
      const turn = turnOf(params);
      if (turn !== undefined && runningTurn !== undefined && turn !== runningTurn) return NOTHING;
      // Codex counts cached tokens inside its input; the row shows the two apart.
      const cached = last.cached ?? 0;
      const input = last.input === undefined ? undefined : Math.max(last.input - cached, 0);
      const record = /** @type {import("./types").UsageCounts} */ ({
        input,
        cacheRead: last.cached,
        cacheWrite: last.cacheWrite,
        output: last.output,
        reasoning: last.reasoning,
      });
      if (!hasTokens(record)) return NOTHING;
      return [decodeMs === undefined ? record : { ...record, decodeMs }];
    }
    return NOTHING;
  }

  /**
   * A turn's beginning or end in a notification too long to be parsed: a
   * completed turn's carries every item of the turn, tool output included.
   * The thread and the turn's standing are read off the head of the line
   * instead, so that a turn is never left running.
   *
   * @param {string} line
   * @returns {import("./types").UsageCounts[]}
   */
  function onLongTurnNote(line) {
    const note = readTurnNote(line);
    if (!note || !isSessionThread(note.id)) return NOTHING;
    if (note.method === "turn/started") onTurnBegins(note.id, note.turn);
    else turnRunning = false;
    return NOTHING;
  }

  /**
   * @param {string} line
   * @param {number} at
   * @returns {import("./types").UsageCounts[]}
   */
  function onStdout(line, at) {
    if (line.length < 2 || line.charCodeAt(0) !== 0x7b) return NOTHING;
    // A response is worth reading only while it can name the thread.
    if (openThreadRequests.size > 0 && line.startsWith('{"id"')) {
      const quoted = RESPONSE_ID.exec(line.slice(0, 128));
      const id = quoted && (quoted[1].startsWith('"') ? quoted[1].slice(1, -1) : quoted[1]);
      if (id && openThreadRequests.has(id)) {
        openThreadRequests.delete(id);
        const named = threadIn(line);
        if (named) threadId = named;
      }
      return NOTHING;
    }
    let message;
    if (LEADING_METHOD.test(line.slice(0, 96))) {
      // Long lines are mostly tool output; only a short notification is parsed.
      if (line.length > 1024 * 1024) return onLongTurnNote(line);
    } else if (line.length > 4096) {
      return NOTHING;
    }
    try {
      message = /** @type {import("./types").StreamMessage} */ (JSON.parse(line));
    } catch {
      return NOTHING;
    }
    if (!message || typeof message !== "object" || typeof message.method !== "string") {
      return NOTHING;
    }
    return onNotification(message, at);
  }

  return { stdin: onStdin, push: onStdout };
}

module.exports = { createCodexUsageParser };
