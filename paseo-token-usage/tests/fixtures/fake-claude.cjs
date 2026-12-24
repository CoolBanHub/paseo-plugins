// @ts-nocheck
"use strict";

// A stand-in for the Claude Code command, for the tap's tests. It reads all
// of its input, then prints what claude-stream.cjs describes and leaves with
// the exit code FAKE_EXIT names. FAKE_MODE picks what it does:
//
//   stream    the two requests of claude-stream.cjs, frame by frame (the usual)
//   bulk      several megabytes with no usage in it, as fast as it can
//   hang      says it is ready and never ends, until a signal ends it
//   graceful  says it is ready and ends cleanly on SIGTERM

const { pieces, BULK_BYTES, BULK_LINE, ERRORS } = require("./claude-stream.cjs");

const mode = process.env.FAKE_MODE ?? "stream";
const exitCode = Number(process.env.FAKE_EXIT ?? "0");
/** How long the stand-in waits between frames, so that generation takes time to read. */
const FRAME_MS = Number(process.env.FAKE_FRAME_MS ?? "15");

let received = 0;
process.stdin.on("data", (chunk) => {
  received += chunk.length;
});
process.stdin.on("end", () => {
  void run();
});
process.stdin.resume();

const sleep = () => new Promise((resolve) => setTimeout(resolve, FRAME_MS));

/** Writes a piece and resolves once it has reached the pipe: leaving before that would cut it off. */
const write = (piece) => new Promise((resolve) => process.stdout.write(piece, resolve));

async function run() {
  for (const text of ERRORS) process.stderr.write(text);
  if (mode === "hang" || mode === "graceful") {
    if (mode === "graceful") process.on("SIGTERM", () => process.exit(0));
    await write("ready\n");
    setInterval(() => undefined, 1000);
    return;
  }
  if (mode === "bulk") {
    let written = 0;
    while (written < BULK_BYTES) {
      await write(BULK_LINE);
      written += Buffer.byteLength(BULK_LINE);
    }
    process.exit(exitCode);
    return;
  }
  for (const piece of pieces(received)) {
    await sleep();
    await write(piece);
  }
  process.exit(exitCode);
}
