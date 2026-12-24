"use strict";

// A transparent tap between Paseo and the Claude Code or Codex command.
//
// Paseo starts the provider behind this process, as
//   sh launch.sh <node> <this file> <socket> <provider> <agent id> <command> [args...]
// which runs
//   node tap.cjs [--drop-electron-run-as-node] <socket> <provider> <agent id> <command> [args...]
//
// The command is started with the same arguments, working directory and
// environment, and everything that crosses its stdio is passed along
// unchanged. What the command prints is also read for token usage, and each
// model request's counts are written as one JSON line to the plugin's socket.
//
// The session must never notice this process. Reading usage is wrapped so that
// nothing it does can hold up, cut off or reorder the streams; a socket that
// is not there costs a report, nothing else; a signal meant for the command is
// passed on, and when the command ends the tap ends the same way.

const { spawn } = require("node:child_process");
const net = require("node:net");
const os = require("node:os");
const { StringDecoder } = require("node:string_decoder");
const { createClaudeUsageParser } = require("./claude-usage.cjs");
const { createCodexUsageParser } = require("./codex-usage.cjs");

/**
 * What this file was started with.
 *
 * @typedef {object} Options
 * @property {boolean} dropElectronRunAsNode  Take the variable launch.sh added back out of the command's environment.
 * @property {string} socket                  Where reports go; "-" reports nowhere.
 * @property {string} provider                "claude", "codex", or "selftest" to pass a command through and read nothing.
 * @property {string} agentId
 * @property {string} command
 * @property {string[]} args
 */

/**
 * How each provider's output is read, by provider name. Codex's reader also
 * follows what Paseo writes to the command.
 *
 * @type {Record<string, () => { push: (line: string, at: number) => import("./types").UsageCounts[], stdin?: (line: string) => import("./types").UsageCounts[] }>}
 */
const PARSERS = {
  claude: createClaudeUsageParser,
  codex: createCodexUsageParser,
};

/** @type {NodeJS.Signals[]} */
const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"];

/** Reports sent and not yet written; beyond this they are dropped. */
const MAX_PENDING_REPORTS = 32;

/** A line of output longer than this is passed along but not read. */
const MAX_LINE = 16 * 1024 * 1024;

/**
 * Splits a stream into lines, keeping a line that spans several chunks whole
 * and a character that does too. A line past `MAX_LINE` is dropped and the
 * reader skips to the next one.
 *
 * @param {(line: string, at: number) => void} onLine
 * @returns {(chunk: Buffer, at: number) => void}
 */
function createLineReader(onLine) {
  const decoder = new StringDecoder("utf8");
  /** @type {string[]} */
  let parts = [];
  let size = 0;
  let skipping = false;
  return (chunk, at) => {
    let text = decoder.write(chunk);
    for (;;) {
      const end = text.indexOf("\n");
      if (end < 0) {
        if (skipping) break;
        parts.push(text);
        size += text.length;
        if (size > MAX_LINE) {
          parts = [];
          size = 0;
          skipping = true;
        }
        break;
      }
      if (!skipping) {
        parts.push(text.slice(0, end));
        onLine(parts.length === 1 ? parts[0] : parts.join(""), at);
      }
      parts = [];
      size = 0;
      skipping = false;
      text = text.slice(end + 1);
    }
  };
}

/**
 * What the command prints, by arrival time.
 *
 * @param {string} provider
 * @param {(counts: import("./types").UsageCounts) => void} report
 */
function createUsageReader(provider, report) {
  // "selftest" is the plugin checking that the tap passes a command through; nothing is read then.
  const makeParser = PARSERS[provider];
  const parser = provider === "selftest" || !makeParser ? undefined : makeParser();
  /** @type {(chunk: Buffer, at: number) => void} */
  const readStdout = parser
    ? createLineReader((line, at) => {
        for (const counts of parser.push(line, at)) report(counts);
      })
    : () => {};
  // Codex is asked which thread it is working on; that is read off its stdin.
  const readRequests = parser && parser.stdin ? parser.stdin : undefined;
  const readStdin = readRequests ? createLineReader((line) => readRequests(line)) : undefined;
  return { stdout: readStdout, stdin: readStdin };
}

/**
 * Writes usage records to the plugin's socket, one JSON line each.
 *
 * @param {string} socket
 * @param {string} provider
 * @param {string} agentId
 * @returns {(counts: import("./types").UsageCounts) => void}
 */
function createReporter(socket, provider, agentId) {
  // Tap and sequence number together name a record, so a row is never written twice.
  const tap = `${process.pid}.${Date.now().toString(36)}`;
  let seq = 0;
  let pending = 0;
  return (counts) => {
    if (pending >= MAX_PENDING_REPORTS) return;
    seq += 1;
    const line = `${JSON.stringify({ v: 1, provider, agentId, tap, seq, ...counts })}\n`;
    pending += 1;
    try {
      const client = net.createConnection(socket, () => client.end(line));
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        client.destroy();
        pending -= 1;
      };
      client.setTimeout(2000, settle);
      client.on("error", settle);
      client.on("close", settle);
    } catch {
      pending -= 1;
    }
  };
}

/**
 * @param {string[]} argv
 * @returns {Options | undefined}
 */
function readOptions(argv) {
  const options = { dropElectronRunAsNode: false };
  let index = 0;
  if (argv[0] === "--drop-electron-run-as-node") {
    options.dropElectronRunAsNode = true;
    index = 1;
  }
  if (argv[index] === "--") index += 1;
  const [socket, provider, agentId, command, ...args] = argv.slice(index);
  if (!socket || !provider || !agentId || !command) return undefined;
  if (provider !== "selftest" && !PARSERS[provider]) return undefined;
  return { ...options, socket, provider, agentId, command, args };
}

/** @param {string[]} argv */
function main(argv) {
  const options = readOptions(argv);
  if (!options) {
    process.stderr.write(
      "token-usage: 用法：tap.cjs [--drop-electron-run-as-node] <socket> <claude|codex|selftest> <agent id> <command> [args...]\n",
    );
    process.exit(64);
    return;
  }

  const env = { ...process.env };
  // Set by launch.sh for this process alone; left out of the command's environment.
  if (options.dropElectronRunAsNode) delete env.ELECTRON_RUN_AS_NODE;

  /** @type {import("node:child_process").ChildProcess} */
  let child;
  try {
    child = spawn(options.command, options.args, { stdio: ["pipe", "pipe", "pipe"], env });
  } catch (error) {
    commandFailed(options.command, /** @type {NodeJS.ErrnoException} */ (error));
    return;
  }

  let exitCode = /** @type {number | null | undefined} */ (undefined);
  let exitSignal = /** @type {NodeJS.Signals | undefined} */ (undefined);
  let finishing = false;
  /** Whether the last of the command's output has left this process. */
  let outputSettled = true;
  /** Whether Paseo's side of the output pipe is gone. */
  let outputBroken = false;
  /** Whether the command is running: past this, a failed signal is no news. */
  let started = false;

  function leave() {
    if (exitSignal) {
      // End by the signal the command ended by, which is how Paseo would see the command itself.
      for (const signal of SIGNALS) process.removeAllListeners(signal);
      try {
        process.kill(process.pid, exitSignal);
      } catch {
        // A signal that cannot be raised again is reported the way a shell reports it.
      }
      exitCode = 128 + (os.constants.signals[exitSignal] ?? 0);
    }
    process.exit(exitCode === undefined || exitCode === null ? 1 : exitCode);
  }

  function finish() {
    if (finishing) return;
    finishing = true;
    if (outputSettled || outputBroken) leave();
    // Otherwise the last write leaves once it is through; a pipe that stays stuck is not waited on.
    else setTimeout(leave, 5000);
  }

  /** Nobody is reading this process any more: the command has nowhere to talk to either. */
  function abandoned() {
    outputBroken = true;
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, 5000);
  }

  /**
   * The command itself could not start. Said the way a shell says it, with
   * the exit code it leaves, so Paseo shows what it would have shown.
   *
   * @param {string} command
   * @param {NodeJS.ErrnoException} error
   */
  function commandFailed(command, error) {
    const reason = error && error.message ? error.message : String(error);
    process.stderr.write(`token-usage: 无法启动 ${command}: ${reason}\n`);
    const code = error && error.code;
    process.exit(code === "ENOENT" ? 127 : code === "EACCES" ? 126 : 1);
  }

  // child → Paseo. Output is sent on first, then read: what is read is what was sent.
  const report = options.socket === "-" ? () => {} : createReporter(options.socket, options.provider, options.agentId);
  const reader = createUsageReader(options.provider, report);
  const output = child.stdout;
  const errors = child.stderr;
  if (output) {
    output.on("data", (/** @type {Buffer} */ chunk) => {
      outputSettled = false;
      let accepted = true;
      try {
        accepted = process.stdout.write(chunk, () => {
          outputSettled = true;
          if (finishing) leave();
        });
      } catch {
        accepted = false;
      }
      try {
        reader.stdout(chunk, Date.now());
      } catch {
        // Reading usage must never hold up the stream.
      }
      if (!accepted) output.pause();
    });
    output.on("end", endOutput);
    output.on("error", endOutput);
  }
  if (errors) {
    errors.on("data", (/** @type {Buffer} */ chunk) => {
      if (!process.stderr.write(chunk)) errors.pause();
    });
    errors.on("end", endErrors);
    errors.on("error", () => {});
  }

  // Paseo → child. Sent on first, then read, like the output.
  process.stdin.on("data", (/** @type {Buffer} */ chunk) => {
    if (child.stdin && !child.stdin.destroyed && !child.stdin.write(chunk)) process.stdin.pause();
    if (!reader.stdin) return;
    try {
      reader.stdin(chunk, Date.now());
    } catch {
      // Reading usage must never hold up the stream.
    }
  });
  process.stdin.on("end", () => {
    if (child.stdin && !child.stdin.destroyed) child.stdin.end();
  });
  process.stdin.on("error", () => {});

  if (child.stdin) {
    child.stdin.on("drain", () => process.stdin.resume());
    // A command that closed its stdin gets no more of Paseo's input.
    child.stdin.on("error", () => process.stdin.pause());
  }
  if (output) process.stdout.on("drain", () => output.resume());
  if (errors) process.stderr.on("drain", () => errors.resume());
  process.stdout.on("error", abandoned);
  process.stderr.on("error", () => {});

  for (const signal of SIGNALS) {
    process.on(signal, () => {
      // The signal was meant for the command; it decides how to end.
      try {
        child.kill(signal);
      } catch {
        // Already gone; its exit is on its way.
      }
    });
  }

  process.on("uncaughtException", (/** @type {unknown} */ error) => {
    // A tap that cannot go on takes the command with it rather than leave it alone with Paseo's pipes.
    try {
      const detail = error instanceof Error ? error.stack || error.message : String(error);
      process.stderr.write(`token-usage: 计数进程出错：${detail}\n`);
    } catch {
      // Nothing to tell it to.
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    setTimeout(() => process.exit(1), 200);
  });

  child.on("spawn", () => {
    started = true;
  });
  child.on("error", (/** @type {NodeJS.ErrnoException} */ error) => {
    if (started) return;
    commandFailed(options.command, error);
  });
  child.on("close", (/** @type {number | null} */ code, /** @type {string | null} */ signal) => {
    exitCode = code;
    exitSignal = /** @type {NodeJS.Signals | null} */ (signal) || undefined;
    finish();
  });

  /** The command's output is over; Paseo's side of it is closed once what came is sent. */
  function endOutput() {
    try {
      process.stdout.end();
    } catch {
      // Already closed.
    }
  }

  function endErrors() {
    try {
      process.stderr.end();
    } catch {
      // Already closed.
    }
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    const detail = error instanceof Error ? error.stack || error.message : String(error);
    process.stderr.write(`token-usage: 计数进程无法启动：${detail}\n`);
    process.exit(70);
  }
}

module.exports = { createLineReader, createReporter, createUsageReader, readOptions };
