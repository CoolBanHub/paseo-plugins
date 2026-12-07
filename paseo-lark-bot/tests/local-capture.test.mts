import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkLocalModelCapture } from "../server/doctor.ts";
import {
  appendLocalModelCapture,
  LOCAL_CAPTURE_KEEP,
  localCaptureLabel,
  readLocalModelCaptureCounts,
  readLocalModelCaptures,
  type LocalCaptureRecord,
} from "../server/local-capture.ts";

function record(index: number, kind = "classify"): LocalCaptureRecord {
  return {
    at: 1_700_000_000_000 + index,
    kind,
    meta: { index },
    request: {
      model: "qwen4",
      system: "规则",
      user: `话题 ${index}`,
      maxTokens: 1024,
      temperature: 0.3,
      json: true,
      thinking: "off",
    },
    response: {
      ok: true,
      text: '{"track":true}',
      raw: '{"track":true}',
      finishReason: "stop",
      promptTokens: 120,
      completionTokens: 12,
      durationMs: 400,
    },
  };
}

/** A capture directory that does not exist yet, under a fresh temporary root. */
function captureDir(): string {
  return join(mkdtempSync(join(tmpdir(), "lark-bot-capture-")), "local-model-captures");
}

function cleanup(dir: string): void {
  rmSync(dirname(dir), { recursive: true, force: true });
}

function quietWarnings(): { messages: string[]; restore: () => void } {
  const original = console.warn;
  const messages: string[] = [];
  console.warn = (...args: unknown[]) => {
    messages.push(args.map(String).join(" "));
  };
  return {
    messages,
    restore: () => {
      console.warn = original;
    },
  };
}

const indexes = (records: LocalCaptureRecord[]) => records.map((entry) => entry.meta.index);
const lines = (...records: LocalCaptureRecord[]) =>
  records.map((entry) => JSON.stringify(entry) + "\n").join("");
const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, offset) => record(from + offset));

describe("appendLocalModelCapture", () => {
  it("appends one JSON line per record, readable only by this user", () => {
    const dir = captureDir();
    try {
      appendLocalModelCapture(dir, record(1));
      appendLocalModelCapture(dir, record(2));
      assert.deepEqual(readdirSync(dir), ["classify.jsonl"]);
      assert.deepEqual(readLocalModelCaptures(join(dir, "classify.jsonl")), [record(1), record(2)]);
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(join(dir, "classify.jsonl")).mode & 0o777, 0o600);
    } finally {
      cleanup(dir);
    }
  });

  it("keeps only the newest records once a file has outgrown the window", () => {
    const dir = captureDir();
    try {
      const total = LOCAL_CAPTURE_KEEP * 2 + 1;
      for (let index = 0; index < total; index += 1) appendLocalModelCapture(dir, record(index));
      const kept = readLocalModelCaptures(join(dir, "classify.jsonl"));
      assert.equal(kept.length, LOCAL_CAPTURE_KEEP + 1);
      assert.deepEqual([kept[0]?.meta.index, kept.at(-1)?.meta.index], [LOCAL_CAPTURE_KEEP, total - 1]);
      // The rewrite left no half-written file behind.
      assert.deepEqual(readdirSync(dir), ["classify.jsonl"]);
    } finally {
      cleanup(dir);
    }
  });

  it("counts a file this process never appended to, however much it changed since", () => {
    const dir = captureDir();
    try {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "classify.jsonl");
      // Written by an earlier process: already at the window's edge.
      const before = LOCAL_CAPTURE_KEEP * 2;
      writeFileSync(path, lines(...range(0, before)));
      appendLocalModelCapture(dir, record(before));
      let kept = readLocalModelCaptures(path);
      assert.deepEqual([kept.length, kept[0]?.meta.index, kept.at(-1)?.meta.index], [
        LOCAL_CAPTURE_KEEP + 1,
        LOCAL_CAPTURE_KEEP,
        before,
      ]);

      // Someone else filled it up again since this process last appended. On
      // the count this process remembered, this append would make it 4002.
      const total = before + LOCAL_CAPTURE_KEEP + 1;
      writeFileSync(path, readFileSync(path, "utf8") + lines(...range(before + 1, LOCAL_CAPTURE_KEEP)));
      appendLocalModelCapture(dir, record(total));
      kept = readLocalModelCaptures(path);
      assert.deepEqual([kept.length, kept[0]?.meta.index, kept.at(-1)?.meta.index], [
        LOCAL_CAPTURE_KEEP + 1,
        total - LOCAL_CAPTURE_KEEP,
        total,
      ]);
    } finally {
      cleanup(dir);
    }
  });

  it("starts a new line after one that a crash cut short", () => {
    const dir = captureDir();
    try {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "classify.jsonl");
      // An earlier process wrote a whole record and died halfway through the next.
      writeFileSync(path, JSON.stringify(record(1)) + "\n" + '{"at":1700000000002,"kind":"clas');
      appendLocalModelCapture(dir, record(3));
      assert.deepEqual(indexes(readLocalModelCaptures(path)), [1, 3]);
      // The cut line keeps a line of its own: it is no record, but it is counted.
      assert.deepEqual(readLocalModelCaptureCounts(dir), { classify: 3 });
      assert.equal(readFileSync(path, "utf8").split("\n").length, 4);
    } finally {
      cleanup(dir);
    }
  });

  it("reports a failure once per message and keeps recording", () => {
    const warnings = quietWarnings();
    const dir = captureDir();
    try {
      mkdirSync(dir, { recursive: true });
      // Not a name a file can have.
      appendLocalModelCapture(dir, record(1, "../escape"));
      appendLocalModelCapture(dir, record(2, "../escape"));
      assert.deepEqual(warnings.messages, [
        "[lark-bot] 本地模型调用数据没有记录下来 非法的采集类别：../escape",
      ]);
      assert.deepEqual(readdirSync(dir), []);

      // What went wrong for one record does not stop the next.
      appendLocalModelCapture(dir, record(3));
      assert.deepEqual(readLocalModelCaptureCounts(dir), { classify: 1 });

      // A directory that cannot be created is reported, not thrown.
      const file = join(dir, "file");
      writeFileSync(file, "not a directory");
      appendLocalModelCapture(join(file, "nested"), record(4));
      assert.equal(warnings.messages.length, 2);
      assert.match(warnings.messages[1] ?? "", /没有记录下来/);
    } finally {
      warnings.restore();
      cleanup(dir);
    }
  });
});

describe("readLocalModelCaptureCounts", () => {
  it("counts the records of every capture file and nothing else", () => {
    const dir = captureDir();
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "rewrite.jsonl"), lines(record(1, "rewrite"), record(2, "rewrite")));
      writeFileSync(
        join(dir, "backfill-classify.jsonl"),
        lines(record(3)) + "\n" + lines(record(4)).trimEnd(),
      );
      writeFileSync(join(dir, "notes.txt"), "not a capture\n");
      writeFileSync(join(dir, "status-review.jsonl.tmp"), "{}\n");
      assert.deepEqual(readLocalModelCaptureCounts(dir), { "backfill-classify": 2, rewrite: 2 });
      assert.deepEqual(readLocalModelCaptureCounts(join(dir, "missing")), {});
    } finally {
      cleanup(dir);
    }
  });
});

describe("localCaptureLabel", () => {
  it("names the passes as the chat shows them, and marks backfills", () => {
    assert.equal(localCaptureLabel("rewrite"), "回复改写");
    assert.equal(localCaptureLabel("status-review"), "状态判断");
    assert.equal(localCaptureLabel("backfill-classify"), "回补 问题分类");
    assert.equal(localCaptureLabel("something-else"), "something-else");
  });
});

describe("checkLocalModelCapture", () => {
  it("creates the directory and reports what has been recorded", () => {
    const dir = captureDir();
    try {
      const empty = checkLocalModelCapture(dir);
      assert.equal(empty.level, "pass");
      assert.match(empty.detail, /已开启，还没有/);
      assert.equal(statSync(dir).mode & 0o777, 0o700);

      appendLocalModelCapture(dir, record(1, "rewrite"));
      appendLocalModelCapture(dir, record(2, "rewrite"));
      appendLocalModelCapture(dir, record(3));
      const check = checkLocalModelCapture(dir);
      assert.equal(check.label, "调用数据采集");
      assert.equal(check.level, "pass");
      assert.match(check.detail, /问题分类 1 · 回复改写 2/);
      assert.match(check.detail, new RegExp(`每类最多保留 ${LOCAL_CAPTURE_KEEP} 条`));
      // The writability probe is removed again.
      assert.deepEqual(readdirSync(dir), ["classify.jsonl", "rewrite.jsonl"]);
    } finally {
      cleanup(dir);
    }
  });

  it("fails when the directory cannot be written", () => {
    const dir = captureDir();
    try {
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o500);
      const check = checkLocalModelCapture(dir);
      assert.equal(check.level, "fail");
      assert.match(check.detail, /无法写入/);
    } finally {
      chmodSync(dir, 0o700);
      cleanup(dir);
    }
  });
});
