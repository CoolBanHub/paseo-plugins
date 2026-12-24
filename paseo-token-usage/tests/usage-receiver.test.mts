import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startUsageReceiver, type UsageReceiver } from "../server/usage-receiver.ts";
import type { UsageRecord } from "../shared/usage.ts";

/** One record as a tap writes it. */
const record = (seq: number, extra: Partial<UsageRecord> = {}): string =>
  `${JSON.stringify({ v: 1, provider: "claude", agentId: "agent-1", tap: "4321.a", seq, input: 10, output: seq, ...extra })}\n`;

/** A tap's connection: it writes its pieces, one write each, and hangs up. It is done when its socket closes, cut off or not. */
function send(path: string, pieces: string[]): Promise<void> {
  return new Promise((resolve) => {
    const socket = connect(path, () => {
      for (const piece of pieces) socket.write(piece);
      socket.end();
    });
    socket.on("error", () => undefined);
    socket.on("close", () => resolve());
  });
}

async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; !condition() && tries < 400; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function withSocketPath(fn: (path: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "token-usage-receiver-"));
  try {
    await fn(join(directory, "usage.sock"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Listens on the path with a server of the test's own. */
function occupy(path: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.resume());
    server.once("error", reject);
    server.listen(path, () => resolve(server));
  });
}

const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

/** A socket file whose listener is gone: a process listened on the path and was killed without cleaning up. */
async function leaveStaleSocket(path: string): Promise<void> {
  const child = spawn(process.execPath, [
    "-e",
    "require('node:net').createServer(() => undefined).listen(process.argv[1], () => console.log('listening'))",
    path,
  ]);
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`the process left with ${code} before it listened`)));
  });
  const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await gone;
}

/** Starts a receiver on the path for the duration of `fn`, and stops it after. */
async function withReceiver(
  path: string,
  onRecord: (record: UsageRecord) => void | Promise<void>,
  fn: (receiver: UsageReceiver, records: UsageRecord[], errors: unknown[]) => Promise<void>,
): Promise<void> {
  const records: UsageRecord[] = [];
  const errors: unknown[] = [];
  const receiver = await startUsageReceiver({
    socketPath: path,
    onRecord: (record) => {
      records.push(record);
      return onRecord(record);
    },
    onError: (error) => void errors.push(error),
  });
  try {
    await fn(receiver, records, errors);
  } finally {
    await receiver.close();
  }
}

test("records arrive in order, however their lines are cut", async () => {
  await withSocketPath((path) => withReceiver(path, () => undefined, async (receiver, records) => {
    assert.ok(receiver.listening);
    await send(path, [record(1).slice(0, 20), `${record(1).slice(20)}${record(2)}`, record(3)]);
    await until(() => records.length >= 3);
    assert.deepEqual(records.map((entry) => entry.seq), [1, 2, 3]);
    assert.equal(records[0]?.tap, "4321.a");
  }));
});

test("a line that is not a record is dropped, and the rest of the connection still arrives", async () => {
  await withSocketPath((path) => withReceiver(path, () => undefined, async (_receiver, records) => {
    await send(path, [
      "not json\n",
      '{"v":1,"provider":"gemini"}\n',
      record(1),
      `${JSON.stringify({ v: 1, provider: "codex", agentId: "agent-1", tap: "4321.a", seq: 2, output: -1 })}\n`,
      record(3),
    ]);
    await until(() => records.length >= 2);
    assert.deepEqual(records.map((entry) => entry.seq), [1, 3]);
  }));
});

test("a connection that keeps on writing is cut off after a tap's worth of records", async () => {
  await withSocketPath((path) => withReceiver(path, () => undefined, async (_receiver, records) => {
    await send(path, [Array.from({ length: 200 }, (_, index) => record(index + 1)).join("")]);
    await until(() => records.length >= 64);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(records.length, 64);
  }));
});

test("the socket is gone once the receiver stops, and the path can be listened on again", async () => {
  await withSocketPath(async (path) => {
    await withReceiver(path, () => undefined, async (receiver) => {
      assert.ok(existsSync(path));
      assert.ok(receiver.listening);
    });
    assert.ok(!existsSync(path));
    await withReceiver(path, () => undefined, async () => undefined);
  });
});

test("a socket file left behind is replaced; one a live process holds is left alone", async () => {
  await withSocketPath(async (path) => {
    await leaveStaleSocket(path);
    assert.ok(existsSync(path));
    await withReceiver(path, () => undefined, async () => undefined);

    const live = await occupy(path);
    try {
      await assert.rejects(startUsageReceiver({ socketPath: path, onRecord: () => undefined }), /另一个进程已经在/);
    } finally {
      await close(live);
    }
  });
});

test("a file in the socket's place that is not a socket is said so, and left alone", async () => {
  await withSocketPath(async (path) => {
    writeFileSync(path, "keep");
    await assert.rejects(startUsageReceiver({ socketPath: path, onRecord: () => undefined }), /不是 socket/);
    assert.equal(readFileSync(path, "utf8"), "keep");
  });
});

test("a handler that fails is reported, and the socket goes on taking records", async () => {
  await withSocketPath((path) => {
    let count = 0;
    return withReceiver(path, () => {
      count += 1;
      if (count === 1) throw new Error("first fails");
      if (count === 2) return Promise.reject(new Error("second fails too"));
      return undefined;
    }, async (_receiver, records, errors) => {
      await send(path, [record(1), record(2), record(3)]);
      await until(() => errors.length >= 2 && records.length >= 3);
      assert.deepEqual(errors.map((error) => (error as Error).message), ["first fails", "second fails too"]);
      assert.equal(count, 3);
    });
  });
});
