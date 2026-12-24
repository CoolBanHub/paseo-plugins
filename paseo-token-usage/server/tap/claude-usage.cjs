"use strict";

// Token usage of each model request, read from Claude Code's stream-json
// output. Paseo runs `claude` with `--output-format stream-json` and partial
// messages, so every line of the CLI's stdout is one JSON message. This reads
// two kinds of them and leaves the rest to Paseo:
//
//   - `stream_event`: the Anthropic API's streaming frames, forwarded as they
//     arrive. Their arrival times bound a request's generation.
//   - `assistant`: one settled assistant message, carrying `message.usage`
//     with the request's final counts.
//
// One record is read per assistant message of the session's own conversation.
// Subagent messages travel the same stream under a `parent_tool_use_id`;
// they are left out, as ZCode's and dsh's rows leave subagent requests out.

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
  return [usage.input, usage.cacheRead, usage.cacheWrite, usage.output].some(
    (value) => value !== undefined && value > 0,
  );
}

/**
 * A request's final counts from `message.usage`. The cache-write count sits
 * in `cache_creation_input_tokens`; newer API versions spread it over the two
 * cache lifetimes in `cache_creation` instead.
 *
 * @param {import("./types").StreamMessage} message
 * @returns {import("./types").UsageCounts | undefined}
 */
function readUsage(message) {
  const detail = /** @type {import("./types").StreamMessage} */ (message.message);
  const usage = /** @type {import("./types").StreamMessage} */ (detail && detail.usage);
  if (!usage || typeof usage !== "object") return undefined;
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
  if ([input, cacheRead, cacheWrite, output].every((value) => value === undefined)) return undefined;
  return { input, cacheRead, cacheWrite, output };
}

/** What a line completes when it completes nothing. */
const NOTHING = /** @type {import("./types").UsageCounts[]} */ ([]);

/**
 * The request being streamed: when its first and its latest content frame
 * arrived, by the tap's clock.
 *
 * @typedef {object} StreamWindow
 * @property {number} first
 * @property {number} last
 */

/**
 * Reads usage records out of stream-json lines.
 *
 * `push(line, at)` takes one stdout line without its newline and the time it
 * arrived (epoch ms), and returns the usage records that line completes.
 */
function createClaudeUsageParser() {
  /** @type {StreamWindow | null} */
  let streaming = null;

  /**
   * @param {import("./types").StreamMessage} message
   * @param {number} at
   * @returns {import("./types").UsageCounts[]}
   */
  function onStreamEvent(message, at) {
    const event = /** @type {import("./types").StreamMessage} */ (message.event);
    const type = event && event.type;
    if (type === "message_start") {
      // A request begins; its frames open the window.
      streaming = null;
    } else if (type === "content_block_start" || type === "content_block_delta") {
      if (!streaming) streaming = { first: at, last: at };
      streaming.last = at;
    }
    return NOTHING;
  }

  /**
   * @param {import("./types").StreamMessage} message
   * @returns {import("./types").UsageCounts[]}
   */
  function onAssistant(message) {
    const usage = readUsage(message);
    // A subagent's message ends no window of the session's own.
    if (branchOf(message) !== "") return NOTHING;
    const window = streaming;
    streaming = null;
    if (!usage || !hasTokens(usage)) return NOTHING;
    const decodeMs = window && window.last > window.first ? window.last - window.first : undefined;
    return [decodeMs === undefined ? usage : { ...usage, decodeMs }];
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
