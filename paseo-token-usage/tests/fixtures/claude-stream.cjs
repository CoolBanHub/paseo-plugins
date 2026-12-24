// @ts-nocheck
"use strict";

// What a stand-in for the Claude Code command prints, as the bytes it prints.
// Shared by the stand-in (fake-claude.cjs) and the test that checks the tap
// passed exactly these bytes along.

/** A streaming frame as Claude Code forwards it. */
const frame = (event, parent = null) => ({ type: "stream_event", uuid: "u", session_id: "s", parent_tool_use_id: parent, event });

const line = (value) => `${JSON.stringify(value)}\n`;

const usage = (input, cacheRead, cacheWrite, output) => ({
  input_tokens: input,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheWrite,
  output_tokens: output,
});

/** Two model requests of the session's own, a subagent's between them, and the lines around them. */
const LINES = [
  line({ type: "system", subtype: "init", session_id: "s", model: "claude-sonnet-4-5" }),
  // First request: a message that answers with a tool call.
  line(frame({ type: "message_start", message: { id: "msg_1", usage: usage(1200, 45000, 0, 1) } })),
  line(frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })),
  line(frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好" } })),
  line(frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "，世界" } })),
  line(frame({ type: "content_block_stop", index: 0 })),
  line(frame({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 100 } })),
  line(frame({ type: "message_stop" })),
  line({
    type: "assistant",
    uuid: "u",
    session_id: "s",
    parent_tool_use_id: null,
    message: { id: "msg_1", type: "message", role: "assistant", usage: usage(1200, 45000, 0, 100), content: [] },
  }),
  // The tool's result, far longer than a pipe buffer holds.
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "x".repeat(300000) }] } }),
  // A subagent's request: read past, not counted.
  line(frame({ type: "message_start", message: { id: "msg_sub", usage: usage(900, 0, 0, 1) } }, "toolu_sub")),
  line(frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "子智能体" } }, "toolu_sub")),
  line(frame({ type: "message_stop" }, "toolu_sub")),
  line({
    type: "assistant",
    uuid: "u",
    session_id: "s",
    parent_tool_use_id: "toolu_sub",
    message: { id: "msg_sub", type: "message", role: "assistant", usage: usage(900, 0, 0, 300), content: [] },
  }),
  // Second request: the tool call's arguments stream as JSON.
  line(frame({ type: "message_start", message: { id: "msg_2", usage: usage(50000, 49000, 900, 1) } })),
  line(frame({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_2", name: "Bash", input: {} } })),
  line(frame({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"' } })),
  line(frame({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: 'ls"}' } })),
  line(frame({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 40 } })),
  line(frame({ type: "message_stop" })),
  line({
    type: "assistant",
    uuid: "u",
    session_id: "s",
    parent_tool_use_id: null,
    message: { id: "msg_2", type: "message", role: "assistant", usage: usage(50000, 49000, 900, 40), content: [] },
  }),
  line({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 4321,
    num_turns: 2,
    total_cost_usd: 0.12,
    usage: usage(51200, 94000, 900, 140),
  }),
];

/** What the usage records hold, without identity and without timing. */
const COUNTS = [
  { input: 1200, cacheRead: 45000, cacheWrite: 0, output: 100 },
  { input: 50000, cacheRead: 49000, cacheWrite: 900, output: 40 },
];

/** What the stand-in writes to stderr; nothing in it is usage. */
const ERRORS = ["Claude Code 2.1.334\n", "warning: something on stderr\n"];

/**
 * The lines as the stand-in writes them: every third one arrives in two
 * parts, cut where a multi-byte character is if the line has one. The first
 * line says how many bytes of input the stand-in was given.
 *
 * @param {number} received
 * @returns {Buffer[]}
 */
function pieces(received) {
  const out = [Buffer.from(line({ type: "echo", stdin_bytes: received }))];
  LINES.forEach((text, index) => {
    const bytes = Buffer.from(text, "utf8");
    if (index % 3 !== 0) {
      out.push(bytes);
      return;
    }
    // Inside the first multi-byte character, or the middle of a line without one.
    const multi = bytes.findIndex((byte) => byte >= 0x80);
    const cut = multi < 0 ? Math.floor(bytes.length / 2) : multi + 1;
    out.push(bytes.subarray(0, cut), bytes.subarray(cut));
  });
  return out;
}

/** Output with no usage in it, larger than the pipes between the stand-in, the tap and the test hold. */
const BULK_BYTES = 6 * 1024 * 1024;
const BULK_LINE = line({ type: "stream_event", event: { type: "content_block_delta", delta: { text: "0123456789".repeat(60) } } });

module.exports = { LINES, COUNTS, ERRORS, BULK_BYTES, BULK_LINE, pieces, line };
