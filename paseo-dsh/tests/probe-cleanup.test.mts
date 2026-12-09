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
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import {
  decodeZstdFrames,
  removeEmptyProbeSession,
  streamZstdTail,
  sweepEmptyProbeSessions,
  type ZstdDecompress,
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

/** dsh writes checksummed frames; Node only adds the checksum when asked through params. */
function dshFrame(text: string): Buffer {
  return zstdCompressSync(Buffer.from(text, "utf8"), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
}

/** dsh flushes one frame at a time, so compress each part on its own. */
function writeFramedSession(home: string, id: string, parts: readonly string[]): string {
  const dir = join(home, "sessions", "--tmp--", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session.v4.jsonl.zstd"), Buffer.concat(parts.map(dshFrame)));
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

test("streamZstdTail keeps complete frames when the last frame is cut inside its checksum", async () => {
  const home = tempHome();
  try {
    const file = join(home, "session.v4.jsonl.zstd");
    const frame = (n: number) => dshFrame(`${JSON.stringify({ type: "user/message", seq: n })}\n`);
    // This frame stopped two bytes short of the end of its checksum.
    const last = frame(3);
    writeFileSync(file, Buffer.concat([frame(1), frame(2), last.subarray(0, last.length - 2)]));

    const tail = await streamZstdTail(file);
    assert.ok(tail, "expected the complete frames to survive");
    assert.ok(tail.includes('"seq":1') && tail.includes('"seq":2'), "complete frames are kept");
    assert.ok(!tail.includes('"seq":3'), "the cut frame is dropped");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("decodeZstdFrames yields each frame once when the decoder keeps decoding the frames behind it", () => {
  // zstdDecompressSync decodes the frames behind the first one on Node 26, and
  // on Node 22 after a frame that ends on a 16 KiB output boundary. Model that
  // on every version: decoding to the end of the buffer repeats the frames
  // ahead of the offset. A run-length block states its expanded size, so the
  // end of the frame holding it is the easiest to get wrong.
  const padding = `${"x".repeat(16 * 1024 - 1)}\n`;
  const logs = [
    ["ordinary frames", ['{"seq":1}\n', '{"seq":2}\n', '{"seq":3}\n']],
    ["a frame that fills whole 16 KiB chunks", ['{"seq":1}\n', padding, '{"seq":3}\n']],
    ["a frame with a run-length block", ['{"seq":1}\n', `${"x".repeat(300000)}\n`, '{"seq":3}\n']],
  ] as const;
  for (const [label, plain] of logs) {
    const frames = plain.map(dshFrame);
    const greedy: ZstdDecompress = (slice) => {
      const decoded: Buffer[] = [];
      for (;;) {
        const index = frames.findIndex((frame) => frame.length <= slice.length && slice.subarray(0, frame.length).equals(frame));
        if (index < 0) break;
        decoded.push(zstdDecompressSync(frames[index]));
        slice = slice.subarray(frames[index].length);
      }
      if (!decoded.length) throw new Error("not the start of a complete frame");
      return Buffer.concat(decoded);
    };

    assert.equal(decodeZstdFrames(Buffer.concat(frames), 1024 * 1024, greedy), plain.join(""), label);
  }
});

test("streamZstdTail reads a frame that zstd stored with a run-length block", async () => {
  const home = tempHome();
  try {
    const file = join(home, "session.v4.jsonl.zstd");
    // The block header states the 300001 bytes this frame expands to; the block itself takes one.
    const run = `${"x".repeat(300000)}\n`;
    writeFileSync(file, Buffer.concat([dshFrame('{"seq":1}\n'), dshFrame(run), dshFrame('{"seq":3}\n')]));

    assert.equal(await streamZstdTail(file), `{"seq":1}\n${run}{"seq":3}\n`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("decodeZstdFrames keeps the complete frames around a torn one", () => {
  const frame = (n: number) => dshFrame(`{"seq":${n}}\n`);
  const torn = frame(2);
  // A frame cut at the end of the log, as one still being written is, or left
  // behind by a crash. Its block layout is completed by the bytes of the frame
  // behind it, so only its checksum reports the cut.
  const cuts = [
    ["mid-block", torn.subarray(0, torn.length - 6)],
    ["inside its checksum", torn.subarray(0, torn.length - 2)],
  ] as const;
  for (const [where, cut] of cuts) {
    // At the end of the log the cut frame may still yield part or all of its
    // unchecked content, depending on the Node version; nothing more.
    const tail = decodeZstdFrames(Buffer.concat([frame(1), cut]), 4096) ?? "";
    assert.ok(tail.startsWith('{"seq":1}\n'), `the frame before one cut ${where} is kept`);
    assert.ok('{"seq":2}\n'.startsWith(tail.slice('{"seq":1}\n'.length)), `a frame cut ${where} adds no more than a fragment of itself`);

    assert.equal(
      decodeZstdFrames(Buffer.concat([frame(1), cut, frame(3)]), 4096),
      '{"seq":1}\n{"seq":3}\n',
      `a frame cut ${where} is dropped whole when another frame follows`,
    );
  }
});

test("decodeZstdFrames still reads the frame behind a torn one that carries no checksum", () => {
  const frame = (n: number) => zstdCompressSync(Buffer.from(`{"seq":${n}}\n`, "utf8"));
  const torn = frame(2);
  // Without a checksum the cut frame decodes, taking the start of the frame
  // behind it for its own block. That frame must still be reached.
  const log = decodeZstdFrames(Buffer.concat([frame(1), torn.subarray(0, torn.length >> 1), frame(3)]), 4096);
  assert.ok(log, "the log is read");
  assert.ok(log.startsWith('{"seq":1}\n'), "the frame before the torn one is kept");
  assert.ok(log.includes('"seq":3'), "the frame behind the torn one is kept");
});

test("cleanup reads every frame of a log dsh flushed more than once", () => {
  const home = tempHome();
  try {
    const empty = writeFramedSession(home, "probe-framed", [
      EMPTY_PROBE,
      '{"type":"permission/preset","seq":3,"data":{"preset":"workspace-write"}}\n',
    ]);
    const used = writeFramedSession(home, "used-framed", [
      EMPTY_PROBE,
      `${JSON.stringify({ type: "user/message", seq: 3, data: { content: "hi" } })}\n`,
    ]);

    assert.equal(removeEmptyProbeSession("probe-framed", { home }), true, "a probe is empty however many frames it was written in");
    assert.equal(existsSync(empty), false);
    assert.equal(removeEmptyProbeSession("used-framed", { home }), false, "a conversation event in a later frame keeps the session");
    assert.equal(existsSync(join(used, "session.v4.jsonl.zstd")), true);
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
