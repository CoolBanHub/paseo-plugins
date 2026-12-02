import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import {
  removeEmptyProbeSession,
  streamZstdTail,
  sweepEmptyProbeSessions,
} from "../server/probe-cleanup.ts";

const EMPTY_PROBE = [
  '{"type":"session","version":4,"id":"probe"}',
  '{"type":"permission/preset","seq":0,"data":{"preset":"workspace-write"}}',
  '{"type":"sandbox/mode","seq":1,"data":{"mode":"workspace-write"}}',
  '{"type":"approval/policy","seq":2,"data":{"policy":"ask"}}',
].join("\n") + "\n";

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "dsh-probe-cleanup-"));
}

function writeSession(home: string, id: string, body: string): string {
  const dir = join(home, "sessions", "--tmp--", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(body, "utf8")));
  return dir;
}

function writeWorkspace(home: string, archived: string[], members: string[] = []): void {
  const dir = join(home, "storages");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({
    global: { archivedSessionIds: archived },
    tables: { workspaces: { workspace: { sessionIds: members } } },
  }));
}

test("removes an empty probe session and its projection cache", () => {
  const home = tempHome();
  try {
    const id = "probe-empty";
    const dir = writeSession(home, id, EMPTY_PROBE);
    const cache = join(home, "storages", "session_projcache", "sessions", `${id}.json`);
    mkdirSync(join(cache, ".."), { recursive: true });
    writeFileSync(cache, "{}");

    assert.equal(removeEmptyProbeSession(id, { home }), true);
    assert.equal(existsSync(dir), false);
    assert.equal(existsSync(cache), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("keeps a session with a user event", () => {
  const home = tempHome();
  try {
    const id = "probe-used";
    const dir = writeSession(home, id, `${EMPTY_PROBE}{"type":"user/message","seq":4}\n`);
    assert.equal(removeEmptyProbeSession(id, { home }), false);
    assert.equal(existsSync(dir), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("keeps archived sessions and workspace members", () => {
  const home = tempHome();
  try {
    const archived = writeSession(home, "archived-probe", EMPTY_PROBE);
    const member = writeSession(home, "member-probe", EMPTY_PROBE);
    writeWorkspace(home, ["session-archived-probe"], ["session-member-probe"]);

    assert.equal(removeEmptyProbeSession("archived-probe", { home }), false);
    assert.equal(removeEmptyProbeSession("member-probe", { home }), false);
    assert.equal(existsSync(archived), true);
    assert.equal(existsSync(member), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("sweeps only stale empty probes", () => {
  const home = tempHome();
  try {
    const stale = writeSession(home, "stale-probe", EMPTY_PROBE);
    const recent = writeSession(home, "recent-probe", EMPTY_PROBE);
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(stale, old, old);
    utimesSync(join(stale, "session.v4.jsonl.zstd"), old, old);

    const removed = sweepEmptyProbeSessions(["stale-probe", "recent-probe"], {
      home,
      minAgeMs: 60 * 60_000,
    });

    assert.deepEqual(removed, ["stale-probe"]);
    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(recent), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("sweep reports used sessions so their caller can stop hiding them", () => {
  const home = tempHome();
  try {
    const stale = writeSession(home, "stale-probe", EMPTY_PROBE);
    // Modified just now, so the age guard alone would spare it: a session that
    // was used is real however recent it is.
    const used = writeSession(home, "used-session", `${EMPTY_PROBE}{"type":"user/message","seq":4}\n`);
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(stale, old, old);
    utimesSync(join(stale, "session.v4.jsonl.zstd"), old, old);

    const reported: string[] = [];
    const removed = sweepEmptyProbeSessions(["stale-probe", "used-session", "vanished-probe"], {
      home,
      minAgeMs: 60 * 60_000,
      onUsed: (sessionId) => reported.push(sessionId),
    });

    assert.deepEqual(removed, ["stale-probe"]);
    assert.deepEqual(reported, ["used-session"]);
    assert.equal(existsSync(used), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("streamZstdTail keeps the newest window when multi-frame output exceeds the budget", async () => {
  const home = tempHome();
  try {
    const file = join(home, "session.v4.jsonl.zstd");
    // Write 4 separate zstd frames, each ~120 bytes decompressed (total ~480 bytes),
    // and read with a 260-byte tail budget. Previously this returned empty.
    const frames = [1, 2, 3, 4].map((n) =>
      zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "user/message", seq: n, pad: "x".repeat(80) })}\n`, "utf8")));
    writeFileSync(file, Buffer.concat(frames));

    const tail = await streamZstdTail(file, 260);
    assert.ok(tail && tail.length > 0, "expected newest window instead of empty output");
    assert.ok(!tail.includes('"seq":1'), "oldest frame should be dropped");
    assert.ok(tail.includes('"seq":4'), "newest frame should be preserved");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("streamZstdTail drops the partial first line when a single frame is cut", async () => {
  const home = tempHome();
  try {
    const file = join(home, "session.v4.jsonl.zstd");
    // One frame of 2000 ~100-byte lines (~200 KiB) read with a 100,000-byte
    // window. The decoder emits ~16 KiB chunks, so dropping whole chunks
    // leaves the window starting inside a line.
    const text = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
      .flatMap((h) => Array.from({ length: 200 }, (_, n) => h * 200 + n))
      .map((n) => `${JSON.stringify({ type: "user/message", seq: n, pad: "x".repeat(70) })}\n`)
      .join("");
    writeFileSync(file, zstdCompressSync(Buffer.from(text, "utf8")));

    const tail = await streamZstdTail(file, 100_000);
    assert.ok(tail, "expected the newest window");
    const lines = tail.split("\n").filter((line) => line.trim());
    assert.ok(lines.length > 800 && lines.length < 1000, `expected roughly the newest 1000 lines, got ${lines.length}`);
    const seqs = lines.map((line) => (JSON.parse(line) as { seq: number }).seq);
    assert.ok(seqs.every((seq, index) => index === 0 || seq === seqs[index - 1] + 1), "kept lines are whole and in order");
    assert.equal(seqs[seqs.length - 1], 1999, "the newest line survives");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("streamZstdTail keeps complete frames when the last frame is torn", async () => {
  const home = tempHome();
  try {
    const file = join(home, "session.v4.jsonl.zstd");
    const frame = (n: number) =>
      zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "user/message", seq: n, pad: "x".repeat(2000) })}\n`, "utf8"));
    // The last frame is cut in half, as a log still being written would be.
    const torn = frame(3);
    writeFileSync(file, Buffer.concat([frame(1), frame(2), torn.subarray(0, torn.length >> 1)]));

    const tail = await streamZstdTail(file);
    assert.ok(tail, "expected the complete frames to survive");
    assert.ok(tail.includes('"seq":1') && tail.includes('"seq":2'), "complete frames are kept");
    assert.ok(!tail.includes('"seq":3'), "the torn frame is dropped");
    for (const line of tail.split("\n").filter((entry) => entry.trim())) {
      assert.equal(typeof JSON.parse(line), "object");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("removeEmptyProbeSession rejects invalid sessionIds and symlinks escaping sessions root", () => {
  const home = tempHome();
  const outside = mkdtempSync(join(tmpdir(), "dsh-outside-"));
  try {
    // Create a valid cwd bucket and an empty probe log inside `outside` so
    // any traversal or symlink escape would otherwise satisfy the empty-probe check.
    mkdirSync(join(home, "sessions", "--tmp--"), { recursive: true });
    writeFileSync(join(outside, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(EMPTY_PROBE, "utf8")));

    for (const badId of ["", ".", "..", "../--tmp--", "../../outside", "a/b", "a\\b"]) {
      assert.equal(removeEmptyProbeSession(badId, { home }), false);
    }

    // Even with a valid-looking sessionId, a symlink pointing outside `sessions/` must be rejected.
    const escapedLink = join(home, "sessions", "--tmp--", "escaped-probe");
    symlinkSync(outside, escapedLink);
    assert.equal(removeEmptyProbeSession("escaped-probe", { home }), false);
    assert.equal(existsSync(outside), true);
    assert.equal(existsSync(join(outside, "session.v4.jsonl.zstd")), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
