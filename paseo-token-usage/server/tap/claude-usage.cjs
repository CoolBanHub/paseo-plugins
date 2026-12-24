"use strict";

// Token usage of each model request, read from Claude Code's stream-json
// output. Paseo runs `claude` with `--output-format stream-json` and partial
// messages, so every line of the CLI's stdout is one JSON message. This reads
// two kinds of them and leaves the rest to Paseo:
//
//   - `stream_event`: the Anthropic API's streaming frames, forwarded as they
//     arrive. `message_start` and `message_delta` say what the request used,
//     and the content frames between them bound its generation.
//   - `assistant`: the message as it settled, read only where no frames came:
//     without partial messages it is the one place the counts are.
//
// One record is read per response of the session's own conversation, as its
// `message_delta` arrives. Not from the `assistant` message: Claude Code 2.1
// writes that before the last frames, so by then the output count is its
// opening value; and an endpoint that reports its usage only at the end of
// the stream (one converted from the Chat protocol) has said nothing but
// zeros by then. Subagent messages travel the same stream under a
// `parent_tool_use_id`; they are left out, as ZCode's and dsh's rows leave
// subagent requests out.

/** A counter as the API reports it: absent, or a non-negative finite number. */
function count(/** @type {unknown} */ value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The conversation a message belongs to: "" for the session's own, an id for a subagent's. */
function branchOf(/** @type {import("./types").StreamMessage} */ message) {
  const parent = message.parent_tool_use_id;
  return typeof parent === "string" ? parent : "";
}

/** Whether anything at all was counted. */
function hasTokens(/** @type {import("./types").UsageCounts} */ usage) {
  return [usage.input, usage.cacheRead, usage.cacheWrite, usage.output, usage.reasoning].some(
    (value) => value !== undefined && value > 0,
  );
}

/**
 * The counts in one `usage` object, wherever it has them. The cache-write
 * count sits in `cache_creation_input_tokens`; newer API versions spread it
 * over the two cache lifetimes in `cache_creation` instead. Thinking tokens
 * are part of the output, and told apart in `output_tokens_details`.
 *
 * @param {unknown} value
 * @returns {import("./types").UsageCounts | undefined}
 */
function readUsage(value) {
  if (!value || typeof value !== "object") return undefined;
  const usage = /** @type {import("./types").StreamMessage} */ (value);
  const input = count(usage.input_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  let cacheWrite = count(usage.cache_creation_input_tokens);
  const lifetimes = /** @type {import("./types").StreamMessage} */ (usage.cache_creation);
  if (cacheWrite === undefined && lifetimes && typeof lifetimes === "object") {
    const fiveMinutes = count(lifetimes.ephemeral_5m_input_tokens);
    const oneHour = count(lifetimes.ephemeral_1h_input_tokens);
    if (fiveMinutes !== undefined || oneHour !== undefined) {
      cacheWrite = (fiveMinutes ?? 0) + (oneHour ?? 0);
    }
  }
  const output = count(usage.output_tokens);
  const details = /** @type {import("./types").StreamMessage} */ (usage.output_tokens_details);
  const reasoning = details && typeof details === "object" ? count(details.thinking_tokens) : undefined;
  if ([input, cacheRead, cacheWrite, output, reasoning].every((field) => field === undefined)) {
    return undefined;
  }
  return { input, cacheRead, cacheWrite, output, reasoning };
}

/**
 * What a response used, from what its start and its end each said. The API
 * names the input and the cache at the start and the output at the end; a
 * stream converted from the Chat protocol says zeros at the start and
 * everything at the end. Each count is taken from wherever it is larger:
 * nothing goes down within one response.
 *
 * @param {import("./types").UsageCounts | undefined} start
 * @param {import("./types").UsageCounts | undefined} end
 * @returns {import("./types").UsageCounts | undefined}
 */
function between(start, end) {
  /** @type {(a: number | undefined, b: number | undefined) => number | undefined} */
  const larger = (a, b) => (a === undefined ? b : b === undefined ? a : Math.max(a, b));
  const usage = {
    input: larger(start && start.input, end && end.input),
    cacheRead: larger(start && start.cacheRead, end && end.cacheRead),
    cacheWrite: larger(start && start.cacheWrite, end && end.cacheWrite),
    output: larger(start && start.output, end && end.output),
    reasoning: larger(start && start.reasoning, end && end.reasoning),
  };
  return Object.values(usage).every((field) => field === undefined) ? undefined : usage;
}

/**
 * The counts without those that were not reported, so that a record says what it has.
 *
 * @param {import("./types").UsageCounts} usage
 * @returns {import("./types").UsageCounts}
 */
function told(usage) {
  for (const field of /** @type {(keyof import("./types").UsageCounts)[]} */ (Object.keys(usage))) {
    if (usage[field] === undefined) delete usage[field];
  }
  return usage;
}

/** What a line completes when it completes nothing. */
const NOTHING = /** @type {import("./types").UsageCounts[]} */ ([]);

/**
 * The response being streamed: what its `message_start` said, when its first
 * and its latest content frame arrived by the tap's clock, and its id.
 *
 * @typedef {object} Response
 * @property {import("./types").UsageCounts | undefined} start
 * @property {number | undefined} first
 * @property {number | undefined} last
 * @property {string} id
 */

/**
 * Reads usage records out of stream-json lines.
 *
 * `push(line, at)` takes one stdout line without its newline and the time it
 * arrived (epoch ms), and returns the usage records that line completes.
 */
function createClaudeUsageParser() {
  /** Set by a `message_start`, cleared once its record is read: null while nothing is streaming. */
  /** @type {Response | null} */
  let response = null;
  /** The response whose record was read from its frames, when it has an id: its assistant message is still to come, or has been. */
  let read = "";

  /**
   * @param {import("./types").StreamMessage} message
   * @param {number} at
   * @returns {import("./types").UsageCounts[]}
   */
  function onStreamEvent(message, at) {
    const event = /** @type {import("./types").StreamMessage} */ (message.event);
    const type = event && event.type;
    if (type === "message_start") {
      // A request begins: its counts and its frames are read from here.
      const detail = /** @type {import("./types").StreamMessage} */ (event.message);
      const id = detail && detail.id;
      response = { start: readUsage(detail && detail.usage), first: undefined, last: undefined, id: typeof id === "string" ? id : "" };
    } else if (type === "content_block_start" || type === "content_block_delta") {
      // A frame of a response whose start was not seen belongs to nothing.
      if (!response) return NOTHING;
      response.last = at;
      if (response.first === undefined) response.first = at;
    } else if (type === "message_delta") {
      // The response is over: everything it used is known by now.
      const window = response;
      response = null;
      if (!window) return NOTHING;
      const usage = between(window.start, readUsage(event.usage));
      if (!usage || !hasTokens(usage)) return NOTHING;
      read = window.id;
      // Generation runs from the first content frame to the last; the tail up to this frame is not generation.
      const decodeMs =
        window.first !== undefined && window.last !== undefined && window.last > window.first
          ? window.last - window.first
          : undefined;
      return [told(decodeMs === undefined ? usage : { ...usage, decodeMs })];
    }
    return NOTHING;
  }

  /**
   * @param {import("./types").StreamMessage} message
   * @returns {import("./types").UsageCounts[]}
   */
  function onAssistant(message) {
    // A subagent's message is not the session's.
    if (branchOf(message) !== "") return NOTHING;
    // Its frames are still to come: the record is read from them.
    if (response) return NOTHING;
    const detail = /** @type {import("./types").StreamMessage} */ (message.message);
    // Its record was read from its frames already.
    if (read && detail && detail.id === read) {
      read = "";
      return NOTHING;
    }
    // No frames came for it, so this message is the one place its counts are.
    const usage = readUsage(detail && detail.usage);
    return usage && hasTokens(usage) ? [told(usage)] : NOTHING;
  }

  return {
    /**
     * @param {string} line
     * @param {number} at
     * @returns {import("./types").UsageCounts[]}
     */
    push(line, at) {
      // The messages read here name their kind first; anything else is not for this parser.
      const match = /^\{"type":"([a-z_]+)"/.exec(line.slice(0, 40));
      if (!match) return NOTHING;
      let message;
      try {
        message = /** @type {import("./types").StreamMessage} */ (JSON.parse(line));
      } catch {
        return NOTHING;
      }
      if (!message || typeof message !== "object") return NOTHING;
      if (match[1] === "stream_event") {
        // A subagent's frames say so themselves; the session's own carry no parent id.
        return branchOf(message) === "" ? onStreamEvent(message, at) : NOTHING;
      }
      if (match[1] === "assistant") return onAssistant(message);
      return NOTHING;
    },
  };
}

module.exports = { createClaudeUsageParser };
