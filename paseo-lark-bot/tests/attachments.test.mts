import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { installMembersHelper, installOutboxHelper, isInsideRoots, outboxRequestSchema, presentedFilesFromTimeline, splitPresentedFiles } from "../server/attachments.ts";

const execFileAsync = promisify(execFile);

describe("attachment outbox helper", () => {
  it("writes one atomic request from CLI arguments", async () => {
    const root = mkdtempSync(join(tmpdir(), "lark-bot-attach-"));
    try {
      const helper = installOutboxHelper(root, process.execPath);
      const outbox = join(root, "outbox");
      await execFileAsync(helper, [
        "--image",
        "/tmp/chart.png",
        "--file",
        "/tmp/report.pdf",
        "--message",
        "结果见附件",
        "--chat",
        "oc_chat",
        "--topic",
        "om_topic",
        "--outbox",
        outbox,
      ]);
      const files = readdirSync(outbox).filter((name) => name.endsWith(".json"));
      assert.equal(files.length, 1);
      const parsed = outboxRequestSchema.parse(JSON.parse(readFileSync(join(outbox, files[0]!), "utf8")));
      assert.equal(parsed.chatId, "oc_chat");
      assert.equal(parsed.topicKey, "om_topic");
      assert.deepEqual(parsed.images, ["/tmp/chart.png"]);
      assert.deepEqual(parsed.files, ["/tmp/report.pdf"]);
      assert.equal(parsed.message, "结果见附件");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("defaults the outbox next to the helper", async () => {
    const root = mkdtempSync(join(tmpdir(), "lark-bot-attach-"));
    try {
      const helper = installOutboxHelper(root, process.execPath);
      await execFileAsync(helper, ["--message", "hi", "--chat", "oc_chat"]);
      const files = readdirSync(join(root, "outbox")).filter((name) => name.endsWith(".json"));
      assert.equal(files.length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an empty request", async () => {
    const root = mkdtempSync(join(tmpdir(), "lark-bot-attach-"));
    try {
      const helper = installOutboxHelper(root, process.execPath);
      await assert.rejects(
        execFileAsync(helper, ["--chat", "oc_chat", "--outbox", join(root, "outbox")]),
        /nothing to send/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("member search helper", () => {
  it("searches users and bots through lark-cli", async () => {
    const root = mkdtempSync(join(tmpdir(), "lark-bot-members-"));
    const cli = join(root, "fake-lark-cli");
    writeFileSync(
      cli,
      `#!${process.execPath}\nconsole.log(JSON.stringify({ ok: true, data: { users: [{ member_id: "ou_zhang", name: "张三" }], bots: [{ member_id: "ou_bot", name: "OpsBot" }] } }));\n`,
    );
    chmodSync(cli, 0o755);
    try {
      const helper = installMembersHelper(root, process.execPath);
      const { stdout } = await execFileAsync(helper, ["--query", "张"], {
        env: { ...process.env, LARK_BOT_CHAT_ID: "oc_chat", LARK_BOT_CLI: cli },
      });
      assert.match(stdout, /\[成员\] 张三/);
      assert.match(stdout, /ou_zhang/);
      assert.doesNotMatch(stdout, /OpsBot/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("isInsideRoots", () => {
  it("accepts descendants and rejects siblings", () => {
    assert.equal(isInsideRoots("/work/project/a.png", ["/work/project"]), true);
    assert.equal(isInsideRoots("/work/project", ["/work/project"]), true);
    assert.equal(isInsideRoots("/work/project2/a.png", ["/work/project"]), false);
    assert.equal(isInsideRoots("/tmp/a.png", ["/work/project", "/tmp"]), true);
  });
});

describe("presented files", () => {
  it("extracts paths from completed present tool calls", () => {
    const files = presentedFilesFromTimeline([
      { type: "tool_call", name: "present", status: "completed", detail: { type: "plain_text", text: "Presented /tmp/chart.png" } },
      { type: "tool_call", name: "bash", status: "completed", detail: { type: "plain_text", text: "Presented /tmp/ignored.png" } },
      { type: "tool_call", name: "present", status: "failed", detail: { type: "plain_text", text: "Presented /tmp/failed.png" } },
      { type: "assistant_message", text: "见附件" },
    ]);
    assert.deepEqual(files, ["/tmp/chart.png"]);
  });

  it("ignores present calls from earlier turns", () => {
    const files = presentedFilesFromTimeline([
      { type: "tool_call", name: "present", status: "completed", detail: { type: "plain_text", text: "Presented /tmp/old.png" } },
      { type: "assistant_message", text: "上一轮" },
      { type: "user_message", text: "新一轮" },
      { type: "tool_call", name: "present", status: "completed", detail: { type: "plain_text", text: "Presented /tmp/new.png" } },
    ]);
    assert.deepEqual(files, ["/tmp/new.png"]);
  });

  it("dedupes paths, handles multiple files and caps the request", () => {
    const files = presentedFilesFromTimeline([
      {
        type: "tool_call",
        name: "present",
        status: "completed",
        detail: { type: "plain_text", text: "Presented /tmp/a.png, /tmp/b.pdf\nPresented /tmp/a.png" },
      },
      {
        type: "tool_call",
        name: "present",
        status: "completed",
        detail: { files: [{ path: "/tmp/c.jpg" }, { filePath: "/tmp/d.txt" }] },
      },
    ]);
    assert.deepEqual(files, ["/tmp/a.png", "/tmp/b.pdf", "/tmp/c.jpg", "/tmp/d.txt"]);

    const capped = presentedFilesFromTimeline([
      {
        type: "tool_call",
        name: "present",
        status: "completed",
        detail: { text: "Presented " + Array.from({ length: 7 }, (_, i) => `/tmp/${i}.png`).join(" ") },
      },
    ]);
    assert.equal(capped.length, 6);
  });

  it("splits images from other files by extension", () => {
    assert.deepEqual(splitPresentedFiles(["/tmp/a.png", "/tmp/b.pdf", "/tmp/c.JPG", "/tmp/d.webp"]), {
      images: ["/tmp/a.png", "/tmp/c.JPG", "/tmp/d.webp"],
      files: ["/tmp/b.pdf"],
    });
  });
});
