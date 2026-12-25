import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listChatBots,
  listChatDirectory,
  listChatMembers,
  parseLarkJson,
  readDepartmentPath,
  readTenantName,
  readThreadMessages,
  readUserProfile,
  replyCard,
  replyMessage,
  resolveLarkCli,
  uploadFile,
  uploadImage,
} from "../server/lark.ts";

describe("parseLarkJson", () => {
  it("parses JSON after leading warnings", () => {
    const payload = parseLarkJson('warn: token refreshed\n{"ok":true}');
    assert.equal(payload?.ok, true);
  });

  it("returns null without an object", () => {
    assert.equal(parseLarkJson("no braces"), null);
    assert.equal(parseLarkJson("{broken"), null);
  });
});

describe("resolveLarkCli", () => {
  it("prefers the explicit path when it is executable", () => {
    // resolveLarkCli probes with accessSync, so the candidate must exist.
    const found = resolveLarkCli(process.execPath, { PATH: "/usr/bin" }, "/home/tester");
    assert.equal(found, process.execPath);
  });

  it("returns null when nothing is executable", () => {
    const found = resolveLarkCli("", { PATH: "/definitely/not/here" }, "/definitely/no/home");
    // The fixed fallbacks (/opt/homebrew, /usr/local) may exist on a dev
    // machine; only demand that none of the fake dirs matched.
    assert.ok(found === null || !found.startsWith("/definitely"));
  });

  it("npm test pins lark-cli to the stub so no suite can reach the real one", () => {
    // A suite that resolves lark-cli without injecting a fake runner gets the
    // stub on every machine, instead of whatever the dev box happens to have.
    const stub = join(process.cwd(), "tests", "fake-lark-cli.sh");
    assert.equal(process.env.LARK_CLI_PATH, stub);
    assert.equal(resolveLarkCli(), stub);
  });
});

describe("applyAppCredentials", () => {
  it("rejects invalid credentials without touching lark-cli", async () => {
    const { applyAppCredentials } = await import("../server/lark.ts");
    let initRan = false;
    try {
      await applyAppCredentials({
        cliPath: "/fake/lark-cli",
        appId: "cli_bad",
        appSecret: "secret",
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ code: 20014, msg: "app secret is empty" }),
        }),
        runInit: async () => {
          initRan = true;
        },
        stopEventBus: async () => {},
      });
      assert.fail("should have thrown");
    } catch (error) {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes("无效"));
    }
    assert.equal(initRan, false, "config init must not run for invalid credentials");
  });

  it("stops the previous app's event bus", async () => {
    const { applyAppCredentials } = await import("../server/lark.ts");
    let stoppedApp: string | null = null;
    await applyAppCredentials({
      cliPath: "/fake/lark-cli",
      appId: "cli_new",
      appSecret: "secret",
      previousAppId: "cli_old",
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ code: 0 }) }),
      runInit: async () => {},
      stopEventBus: async (_cliPath, appId) => {
        stoppedApp = appId;
      },
    });
    assert.equal(stoppedApp, "cli_old");
  });

  it("writes valid credentials and restarts the event bus", async () => {
    const { applyAppCredentials } = await import("../server/lark.ts");
    const calls: { appId: string; secret: string }[] = [];
    let busStopped = false;
    await applyAppCredentials({
      cliPath: "/fake/lark-cli",
      appId: "cli_good",
      appSecret: "secret",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ code: 0, tenant_access_token: "t-gc" }),
      }),
      runInit: async (_cliPath, appId, secret) => {
        calls.push({ appId, secret });
      },
      stopEventBus: async () => {
        busStopped = true;
      },
    });
    assert.deepEqual(calls, [{ appId: "cli_good", secret: "secret" }]);
    assert.equal(busStopped, true);
  });
});

describe("replyCard", () => {
  it("feeds the Card 2.0 JSON through stdin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-card-"));
    const cli = join(dir, "fake-lark-cli");
    writeFileSync(
      cli,
      `#!${process.execPath}
const args = process.argv.slice(2);
let stdin = "";
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
  let card = null;
  try { card = JSON.parse(stdin); } catch {}
  const ok =
    args.includes("--msg-type") &&
    args.includes("interactive") &&
    args.includes("--content") &&
    args.includes("-") &&
    args.includes("--reply-in-thread") &&
    card?.schema === "2.0";
  if (!ok) {
    console.log(JSON.stringify({ ok: false, error: { message: "unexpected argv/stdin" } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, data: { message_id: "om_card" } }));
});
`,
    );
    chmodSync(cli, 0o755);
    try {
      const messageId = await replyCard({
        cliPath: cli,
        messageId: "om_trigger",
        card: { schema: "2.0", body: { elements: [] } },
        replyInThread: true,
      });
      assert.equal(messageId, "om_card");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves multibyte UTF-8 characters split across stdout and stderr chunks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-utf8-"));
    const cli = join(dir, "fake-lark-cli");
    writeFileSync(
      cli,
      `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => {
  const mode = process.env.FAKE_LARK_MODE;
  if (mode === "stderr") {
    const buf = Buffer.from("中文错误：权限不足", "utf8");
    const cut = buf.indexOf(Buffer.from("错", "utf8")) + 1;
    process.stderr.write(buf.subarray(0, cut));
    setTimeout(() => {
      process.stderr.write(buf.subarray(cut));
      process.exit(1);
    }, 20);
    return;
  }
  const buf = Buffer.from(JSON.stringify({ ok: true, data: { message_id: "om_中文测试🚀" } }) + "\\n", "utf8");
  const cut = buf.indexOf(Buffer.from("中", "utf8")) + 1;
  process.stdout.write(buf.subarray(0, cut));
  setTimeout(() => {
    process.stdout.write(buf.subarray(cut));
    process.exit(0);
  }, 20);
});
`,
    );
    chmodSync(cli, 0o755);
    const prevMode = process.env.FAKE_LARK_MODE;
    try {
      delete process.env.FAKE_LARK_MODE;
      const messageId = await replyCard({
        cliPath: cli,
        messageId: "om_trigger",
        card: { schema: "2.0", body: { elements: [] } },
        replyInThread: true,
      });
      assert.equal(messageId, "om_中文测试🚀");

      process.env.FAKE_LARK_MODE = "stderr";
      await assert.rejects(
        () =>
          replyCard({
            cliPath: cli,
            messageId: "om_trigger",
            card: { schema: "2.0", body: { elements: [] } },
            replyInThread: true,
          }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(error.message.includes("中文错误：权限不足"), error.message);
          return true;
        },
      );
    } finally {
      if (prevMode === undefined) delete process.env.FAKE_LARK_MODE;
      else process.env.FAKE_LARK_MODE = prevMode;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("listChatMembers", () => {
  it("parses human members and ignores non-open-id entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-members-"));
    const cli = join(dir, "fake-lark-cli");
    writeFileSync(
      cli,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (!args.includes("+chat-members-list") || !args.includes("oc_chat") || !args.includes("--page-all")) {
  console.log(JSON.stringify({ ok: false, error: { message: "unexpected argv" } }));
  process.exit(0);
}
console.log(JSON.stringify({
  ok: true,
  data: {
    users: [
      { member_id: "ou_a", name: "甲" },
      { member_id: "not-an-open-id", name: "坏数据" },
    ],
    bots: [{ member_id: "ou_bot", name: "机器人" }],
  },
}));
`,
    );
    chmodSync(cli, 0o755);
    try {
      const members = await listChatMembers(cli, "oc_chat");
      assert.deepEqual(members, [{ openId: "ou_a", name: "甲" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readThreadMessages", () => {
  it("lists a topic newest first as the bot, without reactions, and tells a cut listing apart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-thread-"));
    const cli = join(dir, "fake-lark-cli");
    writeFileSync(
      cli,
      `#!${process.execPath}
const args = process.argv.slice(2);
const need = ["im", "+threads-messages-list", "--thread", "omt_topic", "--as", "bot", "--no-reactions", "--order", "desc", "--page-all", "--format", "json"];
const limit = args[args.indexOf("--page-limit") + 1];
if (!need.every((item) => args.includes(item)) || limit === undefined) {
  console.log(JSON.stringify({ ok: false, error: { message: "unexpected argv: " + args.join(" ") } }));
} else if (limit === "1") {
  console.log(JSON.stringify({ ok: true, data: { has_more: true, messages: [{ message_id: "om_new" }] }, meta: { pagination: { complete: false } } }));
} else if (limit === "20") {
  console.log(JSON.stringify({ ok: false, error: { message: "no permission" } }));
} else {
  console.log(JSON.stringify({
    ok: true,
    data: {
      has_more: false,
      messages: [
        { message_id: "", content: "no id" },
        { message_id: "om_new", content: "已发布到生产", create_time: " 2026-12-08 17:53 ", msg_type: "post", sender: { name: "飞书助手", sender_type: "app" } },
        { message_id: "om_old", content: "[Invalid text JSON]", create_time: "2026-12-04 19:18", msg_type: "text", deleted: true, sender: { sender_type: "user" } },
      ],
    },
    meta: { pagination: { complete: true } },
  }));
}
`,
    );
    chmodSync(cli, 0o755);
    try {
      const page = await readThreadMessages(cli, "omt_topic", { maxPages: 6 });
      assert.deepEqual(page, {
        complete: true,
        messages: [
          {
            messageId: "om_new",
            createTime: "2026-12-08 17:53",
            text: "已发布到生产",
            messageType: "post",
            senderType: "app",
            senderName: "飞书助手",
            deleted: false,
          },
          {
            messageId: "om_old",
            createTime: "2026-12-04 19:18",
            text: "[Invalid text JSON]",
            messageType: "text",
            senderType: "user",
            senderName: null,
            deleted: true,
          },
        ],
      });
      assert.equal((await readThreadMessages(cli, "omt_topic")).complete, false);
      // More pages than allowed are clamped to the ceiling, which the stub fails on.
      await assert.rejects(
        readThreadMessages(cli, "omt_topic", { maxPages: 99 }),
        /读取话题消息失败：no permission/u,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readUserProfile / readDepartmentPath / readTenantName", () => {
  it("parses contact fields and walks the department path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-profile-"));
    const cli = join(dir, "fake-lark-cli");
    writeFileSync(
      cli,
      `#!${process.execPath}
const args = process.argv.slice(2);
const path = args.find((arg) => arg.startsWith("/open-apis/"));
if (path && path.includes("/contact/v3/users/ou_peer")) {
  console.log(JSON.stringify({
    ok: true,
    data: { user: { open_id: "ou_peer", name: "赖大昌", department_ids: ["od-dept"] } },
  }));
} else if (path === "/open-apis/contact/v3/departments/od-dept") {
  console.log(JSON.stringify({
    ok: true,
    data: { department: { name: "研发中心", parent_department_id: "od-root" } },
  }));
} else if (path === "/open-apis/contact/v3/departments/od-root") {
  console.log(JSON.stringify({
    ok: true,
    data: { department: { name: "示例公司", parent_department_id: "0" } },
  }));
} else if (path === "/open-apis/tenant/v2/tenant/query") {
  console.log(JSON.stringify({ ok: true, data: { tenant: { name: "示例公司" } } }));
} else {
  console.log(JSON.stringify({ ok: false, error: { message: "unexpected argv: " + args.join(" ") } }));
}
`,
    );
    chmodSync(cli, 0o755);
    try {
      const profile = await readUserProfile(cli, "ou_peer");
      assert.deepEqual(profile, { openId: "ou_peer", name: "赖大昌", departmentId: "od-dept" });
      assert.equal(await readDepartmentPath(cli, "od-dept"), "示例公司 / 研发中心");
      assert.equal(await readTenantName(cli), "示例公司");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("listChatBots", () => {
  it("parses bot open_ids and app ids from the bots bucket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-bots-"));
    const cli = join(dir, "fake-lark-cli");
    writeFileSync(
      cli,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (!args.includes("+chat-members-list") || !args.includes("oc_chat") || !args.includes("bot")) {
  console.log(JSON.stringify({ ok: false, error: { message: "unexpected argv" } }));
  process.exit(0);
}
console.log(JSON.stringify({
  ok: true,
  data: {
    users: [{ member_id: "ou_human", name: "人" }],
    bots: [
      { member_id: "ou_bot", name: "OpsBot", app_id: "cli_ops" },
      { member_id: "not-an-open-id", name: "坏数据" },
    ],
  },
}));
`,
    );
    chmodSync(cli, 0o755);
    try {
      const bots = await listChatBots(cli, "oc_chat");
      assert.deepEqual(bots, [{ openId: "ou_bot", name: "OpsBot", appId: "cli_ops" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("listChatDirectory", () => {
  it("merges users and bots with kind markers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-directory-"));
    const cli = join(dir, "fake-lark-cli");
    writeFileSync(
      cli,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (!args.includes("+chat-members-list") || !args.includes("oc_chat")) {
  console.log(JSON.stringify({ ok: false, error: { message: "unexpected argv" } }));
  process.exit(0);
}
console.log(JSON.stringify({
  ok: true,
  data: {
    users: [
      { member_id: "ou_zhang", name: "张三" },
      { member_id: "not-an-open-id", name: "坏数据" },
    ],
    bots: [{ member_id: "ou_bot", name: "OpsBot", app_id: "cli_ops" }],
  },
}));
`,
    );
    chmodSync(cli, 0o755);
    try {
      const entries = await listChatDirectory(cli, "oc_chat");
      assert.deepEqual(entries, [
        { openId: "ou_bot", name: "OpsBot", kind: "bot", appId: "cli_ops" },
        { openId: "ou_zhang", name: "张三", kind: "user" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("replyMessage", () => {
  it("feeds the reply through stdin instead of argv", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-reply-"));
    const cli = join(dir, "fake-lark-cli");
    writeFileSync(
      cli,
      `#!${process.execPath}
const args = process.argv.slice(2);
let stdin = "";
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
  if (!args.includes("--markdown") || !args.includes("-") || stdin !== "多行回复") {
    console.log(JSON.stringify({ ok: false, error: { message: "unexpected argv/stdin" } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, data: { message_id: "om_x" } }));
});
`,
    );
    chmodSync(cli, 0o755);
    try {
      const messageId = await replyMessage({
        cliPath: cli,
        messageId: "om_trigger",
        text: "多行回复",
        format: "markdown",
        replyInThread: true,
      });
      assert.equal(messageId, "om_x");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("attachment uploads", () => {
  it("stages images and files under /tmp before invoking lark-cli", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-upload-test-"));
    const log = join(dir, "calls.ndjson");
    const cli = join(dir, "fake-lark-cli");
    writeFileSync(
      cli,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const file = args[args.indexOf("--file") + 1];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  args,
  file,
  exists: fs.existsSync(file),
  content: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "",
}) + "\\n");
const isImage = args[1] === "images";
console.log(JSON.stringify({ ok: true, data: isImage ? { image_key: "img_staged" } : { file_key: "file_staged" } }));
`,
    );
    chmodSync(cli, 0o755);
    const image = join(dir, "qr.png");
    const file = join(dir, "report.pdf");
    writeFileSync(image, "png-bytes");
    writeFileSync(file, "pdf-bytes");
    const allowedRoot = process.platform === "win32" ? tmpdir() : "/tmp";
    try {
      assert.equal(await uploadImage(cli, image), "img_staged");
      assert.equal(await uploadFile(cli, file, "report.pdf"), "file_staged");
      const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { file: string; exists: boolean; content: string });
      assert.equal(calls.length, 2);
      assert.ok(calls[0]!.file.startsWith(allowedRoot));
      assert.notEqual(calls[0]!.file, image);
      assert.equal(calls[0]!.content, "png-bytes");
      assert.ok(calls[1]!.file.startsWith(allowedRoot));
      assert.notEqual(calls[1]!.file, file);
      assert.equal(calls[1]!.content, "pdf-bytes");
      assert.equal(existsSync(calls[0]!.file), false, "staged upload copy is cleaned up");
      assert.equal(existsSync(calls[1]!.file), false, "staged upload copy is cleaned up");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
