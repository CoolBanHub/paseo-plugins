import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launcherPath, tapPath } from "../server/paths.ts";
import { readOptions } from "../server/tap/tap.cjs";
import type { UsageRecord } from "../shared/usage.ts";
import stream from "./fixtures/claude-stream.cjs";

/** The tap and its launcher, as the plugin names them. */
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TAP = tapPath(PLUGIN_ROOT);
const LAUNCHER = launcherPath(PLUGIN_ROOT);
const FAKE_CLAUDE = join(PLUGIN_ROOT, "tests", "fixtures", "fake-claude.cjs");
const FAKE_CODEX = join(PLUGIN_ROOT, "tests", "fixtures", "fake-codex.cjs");
/** The launcher is `/bin/sh`. */
const posix = process.platform !== "win32";

/** A shell command that says whether ELECTRON_RUN_AS_NODE reached it and how many arguments it was given, then leaves with 9. */
const REPORT_VARIABLE = 'if [ -n "${ELECTRON_RUN_AS_NODE+x}" ]; then printf present; else printf absent; fi; printf "|%s" "$#"; exit 9';
/** That command as Paseo would name it, with two arguments of its own after the script. */
const REPORTING: [string, ...string[]] = ["/bin/sh", "-c", REPORT_VARIABLE, "sh", "one", "two"];

interface Run {
  code: number | null;
  signal: string | null;
  stdout: Buffer;
  stderr: string;
}

/** Starts a command and waits for it to end, with what it printed. `live` gets the process while it runs. */
function run(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; input?: string; live?: (child: ChildProcess) => void } = {},
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => void stdout.push(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout: Buffer.concat(stdout), stderr }));
    options.live?.(child);
    child.stdin?.end(options.input ?? "");
  });
}

async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; !condition() && tries < 1000; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Resolves once `child` has printed `text`; rejects if it ends first. */
function says(child: ChildProcess, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let seen = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      seen += chunk.toString("utf8");
      if (seen.includes(text)) resolve();
    });
    child.once("close", () => {
      if (!seen.includes(text)) reject(new Error(`ended before saying ${text}: ${seen}`));
    });
    child.once("error", reject);
  });
}

/** A socket of the test's own that keeps what taps report to it. */
async function collecting(socketPath: string) {
  const records: UsageRecord[] = [];
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", (chunk: string) => {
      pending += chunk;
      let end = pending.indexOf("\n");
      while (end >= 0) {
        records.push(JSON.parse(pending.slice(0, end)) as UsageRecord);
        pending = pending.slice(end + 1);
        end = pending.indexOf("\n");
      }
    });
    socket.on("end", () => socket.end());
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return { records, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function withDirectory(fn: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "token-usage-tap-"));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** The environment Paseo starts a wrapped provider with: no ELECTRON_RUN_AS_NODE, unless `extra` brings one. */
function paseoEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return { ...env, ...extra };
}

/** What the plugin hands Paseo: the launcher, which runs the tap, which runs the command. */
const throughLauncher = (
  socket: string,
  provider: string,
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; input?: string },
) => run("/bin/sh", [LAUNCHER, process.execPath, TAP, socket, provider, "agent-1", command, ...args], options);

/** What the stand-in for Claude prints for `input`, the first line saying how much input it had. */
const claudeOutput = (input: string) => Buffer.concat(stream.pieces(Buffer.byteLength(input)));

test("what the tap is started with is read strictly", () => {
  assert.deepEqual(readOptions(["/s.sock", "codex", "a1", "echo", "hi"]), {
    dropElectronRunAsNode: false,
    socket: "/s.sock",
    provider: "codex",
    agentId: "a1",
    command: "echo",
    args: ["hi"],
  });
  assert.equal(readOptions(["--drop-electron-run-as-node", "--", "/s.sock", "claude", "a1", "claude"])?.dropElectronRunAsNode, true);
  assert.equal(readOptions(["/s.sock", "gemini", "a1", "x"]), undefined);
  assert.equal(readOptions(["/s.sock", "codex"]), undefined);
  assert.equal(readOptions([]), undefined);
});

test("a Claude command's output passes through byte for byte, and its usage is read beside it", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const sink = await collecting(join(directory, "usage.sock"));
    try {
      const input = "ping\n";
      const { code, stdout, stderr } = await run(process.execPath, [TAP, join(directory, "usage.sock"), "claude", "agent-1", process.execPath, FAKE_CLAUDE], {
        input,
        env: { ...process.env, FAKE_EXIT: "3" },
      });
      // The first line says the input arrived whole; the rest is the stand-in's bytes, unchanged.
      const expected = claudeOutput(input);
      assert.ok(stdout.equals(expected), `stdout differs: ${stdout.length} bytes against ${expected.length}`);
      assert.equal(stderr, stream.ERRORS.join(""));
      assert.equal(code, 3);
      await until(() => sink.records.length >= 2);
      const { records } = sink;
      // Each model request of the session's own is one record, in order, named for the agent and the tap.
      assert.equal(records.length, 2);
      assert.deepEqual(
        records.map((record) => ({ ...record, tap: "tap", decodeMs: "ms" })),
        stream.COUNTS.map((counts, index) => ({ v: 1, provider: "claude", agentId: "agent-1", tap: "tap", seq: index + 1, ...counts, decodeMs: "ms" })),
      );
      assert.equal(records[0]?.tap, records[1]?.tap);
      assert.match(records[0]?.tap ?? "", /^[0-9]+\.[0-9a-z]+$/);
      // Generation took the time between the request's frames: two waits of the stand-in at least.
      assert.ok((records[0]?.decodeMs ?? 0) >= 20, `decodeMs ${records[0]?.decodeMs}`);
      assert.ok((records[1]?.decodeMs ?? 0) >= 20, `decodeMs ${records[1]?.decodeMs}`);
    } finally {
      await sink.close();
    }
  });
});

test("a Codex command's requests are read on the way in, and its usage on the way out", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const sink = await collecting(join(directory, "usage.sock"));
    try {
      const requests = [
        { id: 1, method: "initialize", params: { clientInfo: { name: "paseo" } } },
        { id: 2, method: "thread/start", params: { cwd: "/work" } },
        { id: 3, method: "turn/start", params: { threadId: "0198a7c0-1111-7000-8000-000000000001", input: [{ text: "你好" }] } },
      ];
      const input = `${requests.map((request) => JSON.stringify(request)).join("\n")}\n`;
      const { code, stdout, stderr } = await run(process.execPath, [TAP, join(directory, "usage.sock"), "codex", "agent-1", process.execPath, FAKE_CODEX], { input });
      assert.equal(code, 0);
      assert.equal(stderr, "codex app-server: logging to stderr\n");
      // Every request was answered and every notification passed on.
      const lines = stdout.toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(lines[0], { id: 1, result: { userAgent: "codex 0.179.0" } });
      assert.equal(lines[1]?.method, "thread/started");
      assert.equal(lines.at(-1)?.method, "turn/completed");
      await until(() => sink.records.length >= 2);
      // The reasoning response, then the tool-call-only one; the subagent's thread and the repeats are not counted.
      assert.deepEqual(
        sink.records.map((record) => ({ ...record, tap: "tap", ...(record.decodeMs === undefined ? {} : { decodeMs: "ms" }) })),
        [
          { v: 1, provider: "codex", agentId: "agent-1", tap: "tap", seq: 1, input: 1000, cacheRead: 10000, output: 300, reasoning: 200, decodeMs: "ms" },
          { v: 1, provider: "codex", agentId: "agent-1", tap: "tap", seq: 2, input: 1000, cacheRead: 12000, output: 80, reasoning: 0 },
        ],
      );
      assert.ok((sink.records[0]?.decodeMs ?? 0) >= 30, `decodeMs ${sink.records[0]?.decodeMs}`);
    } finally {
      await sink.close();
    }
  });
});

test("a socket that is not there costs a report and nothing else", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const input = "ping\n";
    const { code, stdout, stderr } = await run(process.execPath, [TAP, join(directory, "nothing", "usage.sock"), "claude", "agent-1", process.execPath, FAKE_CLAUDE], { input });
    assert.ok(stdout.equals(claudeOutput(input)));
    assert.equal(stderr, stream.ERRORS.join(""));
    assert.equal(code, 0);
  });
});

test("output larger than the pipes hold passes whole, however fast it comes", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const sink = await collecting(join(directory, "usage.sock"));
    try {
      const { code, stdout } = await run(process.execPath, [TAP, join(directory, "usage.sock"), "claude", "agent-1", process.execPath, FAKE_CLAUDE], {
        env: { ...process.env, FAKE_MODE: "bulk", FAKE_EXIT: "5" },
      });
      assert.equal(code, 5);
      // Whole lines of the one line the stand-in writes, up to its size, in order.
      const lineBytes = Buffer.byteLength(stream.BULK_LINE);
      assert.equal(stdout.length % lineBytes, 0);
      assert.ok(stdout.length >= stream.BULK_BYTES - lineBytes);
      const whole = Buffer.from(stream.BULK_LINE.repeat(stdout.length / lineBytes));
      assert.equal(createHash("sha256").update(stdout).digest("hex"), createHash("sha256").update(whole).digest("hex"));
      // Frames that say nothing about usage are read as that.
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(sink.records, []);
    } finally {
      await sink.close();
    }
  });
});

test("the command's exit code is the tap's", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const socket = join(directory, "nothing.sock");
    assert.equal((await run(process.execPath, [TAP, socket, "selftest", "x", "/bin/sh", "-c", "exit 0"])).code, 0);
    assert.equal((await run(process.execPath, [TAP, socket, "selftest", "x", "/bin/sh", "-c", "exit 7"])).code, 7);
  });
});

test("a signal that ends the command ends the tap the same way", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const socket = join(directory, "nothing.sock");
    // The command dies by the signal: so does the tap, which is what Paseo would see without it.
    const killed = await run(process.execPath, [TAP, socket, "selftest", "x", process.execPath, FAKE_CLAUDE], {
      env: { ...process.env, FAKE_MODE: "hang" },
      live: (child) => {
        void says(child, "ready").then(() => child.kill("SIGTERM"), () => undefined);
      },
    });
    assert.equal(killed.signal, "SIGTERM");
    assert.equal(killed.stdout.toString(), "ready\n");
    // The command handles the signal and ends cleanly: the tap ends cleanly too.
    const graceful = await run(process.execPath, [TAP, socket, "selftest", "x", process.execPath, FAKE_CLAUDE], {
      env: { ...process.env, FAKE_MODE: "graceful" },
      live: (child) => {
        void says(child, "ready").then(() => child.kill("SIGTERM"), () => undefined);
      },
    });
    assert.equal(graceful.signal, null);
    assert.equal(graceful.code, 0);
  });
});

test("a command that cannot be started is said, with the exit code a shell leaves", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const socket = join(directory, "nothing.sock");
    const missing = await run(process.execPath, [TAP, socket, "selftest", "x", join(directory, "no-such-command")]);
    assert.equal(missing.code, 127);
    assert.match(missing.stderr, /^token-usage: 无法启动 .*no-such-command: spawn .* ENOENT\n$/);
    const locked = join(directory, "not-executable");
    await writeFile(locked, "x");
    await chmod(locked, 0o600);
    const forbidden = await run(process.execPath, [TAP, socket, "selftest", "x", locked]);
    assert.equal(forbidden.code, 126);
    // Without the provider it cannot know what to read: said, and nothing is started.
    const misused = await run(process.execPath, [TAP, socket, "gemini", "x", "/bin/echo"]);
    assert.equal(misused.code, 64);
    assert.match(misused.stderr, /用法：tap\.cjs/);
  });
});

test("launch.sh runs the tap in Node mode and keeps ELECTRON_RUN_AS_NODE from the command", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const socket = join(directory, "nothing.sock");
    // Paseo starts what it wraps without the variable; the launcher sets it for the tap, which takes it back out.
    const [command, ...args] = REPORTING;
    const dropped = await throughLauncher(socket, "selftest", command, args, { env: paseoEnv() });
    assert.equal(dropped.stdout.toString(), "absent|2");
    assert.equal(dropped.code, 9);
    assert.equal(dropped.stderr, "");
    // Paseo's own built-in Claude CLI needs the variable; a session that has it keeps it.
    const kept = await throughLauncher(socket, "selftest", command, args, { env: paseoEnv({ ELECTRON_RUN_AS_NODE: "1" }) });
    assert.equal(kept.stdout.toString(), "present|2");
    assert.equal(kept.code, 9);
    // Behind the launcher a Claude command is read as it is directly, input and all.
    const sink = await collecting(join(directory, "usage.sock"));
    try {
      const input = "ping\n";
      const claude = await throughLauncher(join(directory, "usage.sock"), "claude", process.execPath, [FAKE_CLAUDE], { env: paseoEnv(), input });
      assert.equal(claude.code, 0);
      assert.ok(claude.stdout.equals(claudeOutput(input)), claude.stdout.subarray(0, 80).toString());
      await until(() => sink.records.length >= 2);
      assert.equal(sink.records.length, 2);
    } finally {
      await sink.close();
    }
  });
});

test("launch.sh runs the command by itself when the tap or the Node is not there", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const socket = join(directory, "nothing.sock");
    const [command, ...args] = REPORTING;
    // Nothing stands between Paseo and the command: not even the variable, which is not passed on.
    const noTap = await run("/bin/sh", [LAUNCHER, process.execPath, join(directory, "no-tap.cjs"), socket, "selftest", "x", command, ...args], { env: paseoEnv() });
    assert.equal(noTap.stdout.toString(), "absent|2");
    assert.equal(noTap.code, 9);
    const noNode = await run("/bin/sh", [LAUNCHER, join(directory, "no-node"), TAP, socket, "selftest", "x", command, ...args], { env: paseoEnv() });
    assert.equal(noNode.stdout.toString(), "absent|2");
    assert.equal(noNode.code, 9);
  });
});
