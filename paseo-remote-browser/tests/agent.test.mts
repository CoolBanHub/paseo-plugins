import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  createRemoteBrowserTool,
  executeRemoteBrowserCommand,
  withRemoteBrowser,
} from "../server/agent.ts";
import { RemoteBrowserRuntime } from "../server/runtime.ts";
import { remoteBrowserInstructions } from "../server/skill.ts";

/** A helper that connects after one /state read, like a launched AI profile. */
async function connectingHelper() {
  const root = await mkdtemp(join(tmpdir(), "remote-browser-agent-"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "server.mjs"), `
    import http from "node:http";
    import { writeFile, appendFile } from "node:fs/promises";
    import { join } from "node:path";
    import { randomBytes, randomUUID } from "node:crypto";
    const token = randomBytes(24).toString("hex");
    const log = join(process.env.REMOTE_BROWSER_HOME, "requests.log");
    let state = { status: "idle", connectionId: null, connection: { mode: null, message: "idle" } };
    let reads = 0;
    const server = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      await appendFile(log, req.method + " " + req.url + " " + body + " " + (req.headers["x-browser-connection"] || "") + "\\n");
      const reply = (code, value) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
      if (req.headers["x-browser-session"] !== token) return reply(403, { error: "no" });
      if (req.url === "/state") {
        if (state.status === "opening_dedicated" && ++reads > 1) {
          state = { ...state, status: "connected", ...(state.connection.mode === "ego"
            ? { targetId: null, tabs: [] }
            : { targetId: "page-1", tabs: [{ targetId: "page-1", url: "about:blank", title: "新标签页" }] }) };
        }
        return reply(200, state);
      }
      if (req.url === "/connect") {
        const input = JSON.parse(body);
        state = { status: "opening_dedicated", connectionId: randomUUID(), connection: { mode: input.mode, profile: input.profile || null, message: "opening" } };
        return reply(202, state);
      }
      if (req.url === "/disconnect") {
        state = { status: "idle", connectionId: null, connection: { mode: null, message: "idle" } };
        return reply(200, state);
      }
      if (req.url === "/tools") return reply(200, { tools: [{ name: "list_pages" }] });
      if (req.url === "/tools/call") return reply(200, { ok: true, connection: req.headers["x-browser-connection"] });
      if (req.url === "/action") {
        const action = JSON.parse(body);
        if (action.type === "navigate") state = { ...state, tabs: state.tabs.map((tab) => tab.targetId === action.targetId ? { ...tab, url: action.url, title: "Navigated" } : tab) };
        if (action.type === "new") state = { ...state, targetId: "page-" + (state.tabs.length + 1), tabs: [...state.tabs, { targetId: "page-" + (state.tabs.length + 1), url: action.url, title: "New" }] };
        return reply(200, { ok: true });
      }
      reply(404, { error: "missing" });
    });
    server.listen(0, "127.0.0.1", async () => {
      await writeFile(join(process.env.REMOTE_BROWSER_HOME, "agent-session.json"), JSON.stringify({ origin: "http://127.0.0.1:" + server.address().port, token }));
      console.log("ready");
    });
    process.on("SIGTERM", () => process.exit(0));
  `);
  return {
    root,
    runtime: new RemoteBrowserRuntime({ runtimeDirectory: () => root, data: join(root, "data") }),
  };
}

test("an AI session opens the browser by itself, asks for the panel and closes it", async () => {
  const { root, runtime } = await connectingHelper();
  const wait = { timeoutMs: 5000, intervalMs: 10 };
  try {
    assert.equal(((await executeRemoteBrowserCommand(runtime, "workspace", { command: "status" }, undefined, wait)) as { status: string }).status, "not_open");
    await assert.rejects(executeRemoteBrowserCommand(runtime, "workspace", { command: "tools" }, undefined, wait), /还没有打开/);
    assert.equal(runtime.currentLease(), null);
    const opened = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "open" }, undefined, wait)) as {
      status: string;
      browser: string;
      connectionId: string;
    };
    assert.equal(opened.status, "connected");
    assert.equal(opened.browser, "dedicated");
    assert.equal(runtime.pendingPanelRequest()?.workspaceId, "workspace");
    // A url fills the blank tab the browser opened with, then opens later pages in new tabs.
    const shown = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "open", url: "https://a.test/" }, undefined, wait)) as {
      targetId: string;
      url: string;
    };
    assert.deepEqual([shown.targetId, shown.url], ["page-1", "https://a.test/"]);
    const next = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "open", url: "https://b.test/" }, undefined, wait)) as {
      targetId: string;
      url: string;
    };
    assert.deepEqual([next.targetId, next.url], ["page-2", "https://b.test/"]);
    const again = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "open" }, undefined, wait)) as {
      connectionId: string;
    };
    assert.equal(again.connectionId, opened.connectionId);
    await assert.rejects(
      executeRemoteBrowserCommand(runtime, "workspace", { command: "open", browser: "existing" }, undefined, { ...wait, idleSeconds: async () => 5 }),
      /先运行 \{"command":"close"\}/,
    );
    await assert.rejects(executeRemoteBrowserCommand(runtime, "other", { command: "status" }, undefined, wait), /另一个工作区/);
    const called = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "call", connectionId: opened.connectionId, name: "list_pages" }, undefined, wait)) as {
      connection: string;
    };
    assert.equal(called.connection, opened.connectionId);
    const tools = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "tools" }, undefined, wait)) as {
      tools: { name: string }[];
    };
    assert.equal(tools.tools[0]?.name, "list_pages");
    // Panels come and go; the AI session keeps the browser.
    const viewer = randomUUID();
    const lease = runtime.open(viewer, "workspace");
    await runtime.release(lease, viewer);
    assert.equal(runtime.currentLease()?.id, lease);
    assert.deepEqual(await executeRemoteBrowserCommand(runtime, "workspace", { command: "close" }, undefined, wait), {
      closed: true,
      message: "已关闭远程浏览器",
    });
    assert.equal(runtime.currentLease(), null);
    assert.equal(runtime.pendingPanelRequest(), null);
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("with nobody at the computer, the person's running browser becomes this computer's own browser and the reply says why", async () => {
  for (const [browser, expected] of [["existing", "dedicated"], ["ego-existing", "ego"]] as const) {
    const { root, runtime } = await connectingHelper();
    try {
      const opened = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "open", browser }, undefined, {
        timeoutMs: 5000,
        intervalMs: 10,
        idleSeconds: async () => 600,
      })) as { status: string; browser: string; message: string };
      assert.deepEqual([opened.status, opened.browser], ["connected", expected]);
      assert.match(opened.message, /10 分钟没人操作.*改用了这台电脑自己的/);
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }
  // Someone at the computer (or no idle reading) keeps the person's own browser, which waits for its Allow prompt.
  for (const idle of [30, null]) {
    const { root, runtime } = await connectingHelper();
    try {
      const opened = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "open", browser: "existing" }, undefined, {
        timeoutMs: 5000,
        intervalMs: 10,
        idleSeconds: async () => idle,
      })) as { browser: string; message: string };
      assert.equal(opened.browser, "existing");
      assert.doesNotMatch(opened.message, /改用/);
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("the person picks the sign-in identity: one is used, several are listed, a new name creates one", async () => {
  const { root, runtime } = await connectingHelper();
  const wait = { timeoutMs: 5000, intervalMs: 10 };
  try {
    assert.deepEqual(await runtime.profiles(), { chrome: [], ego: [] });
    await mkdir(join(root, "data", "dedicated-profile"), { recursive: true });
    await mkdir(join(root, "data", "chrome-profiles", "baller@sleepi.ai"), { recursive: true });
    await mkdir(join(root, "data", "ego-profiles", "旗舰店"), { recursive: true });
    assert.deepEqual(await runtime.profiles(), { chrome: ["默认", "baller@sleepi.ai"], ego: ["旗舰店"] });
    const choose = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "open", url: "https://a.test/" }, undefined, wait)) as {
      status: string;
      profiles: string[];
    };
    assert.equal(choose.status, "choose_profile");
    assert.deepEqual(choose.profiles, ["默认", "baller@sleepi.ai"]);
    const chosen = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "open", profile: "baller@sleepi.ai" }, undefined, wait)) as {
      profile: string;
      message: string;
    };
    assert.equal(chosen.profile, "baller@sleepi.ai");
    assert.doesNotMatch(chosen.message, /新身份/);
    // Already open: a later open without a name keeps that identity.
    assert.equal(
      ((await executeRemoteBrowserCommand(runtime, "workspace", { command: "open" }, undefined, wait)) as { profile: string }).profile,
      "baller@sleepi.ai",
    );
    await executeRemoteBrowserCommand(runtime, "workspace", { command: "close" }, undefined, wait);
    const ego = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "open", browser: "ego" }, undefined, wait)) as {
      profile: string;
    };
    assert.equal(ego.profile, "旗舰店");
    await executeRemoteBrowserCommand(runtime, "workspace", { command: "close" }, undefined, wait);
    const fresh = (await executeRemoteBrowserCommand(runtime, "workspace", { command: "open", profile: "新同事" }, undefined, wait)) as {
      message: string;
    };
    assert.match(fresh.message, /新身份/);
    const log = await readFile(join(root, "data", runtime.currentLease()!.id, "requests.log"), "utf8");
    assert.match(log, /POST \/connect \{"mode":"dedicated","profile":"新同事"\}/);
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("an AI session opens a store's own Ego profile by name and is told to close before switching stores", async () => {
  const { root, runtime } = await connectingHelper();
  const wait = { timeoutMs: 5000, intervalMs: 10 };
  try {
    const opened = (await executeRemoteBrowserCommand(runtime, "workspace", {
      command: "open",
      browser: "ego",
      profile: "旗舰店",
      url: "https://shop.test/",
    }, undefined, wait)) as { browser: string; message: string; url: string };
    assert.equal(opened.browser, "ego");
    assert.match(opened.message, /这台电脑的 Ego（身份：旗舰店）已连接/);
    assert.equal(opened.url, "https://shop.test/");
    await assert.rejects(
      executeRemoteBrowserCommand(runtime, "workspace", { command: "open", browser: "ego", profile: "二店" }, undefined, wait),
      /身份：旗舰店.*身份：二店/,
    );
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("interactive opens get the remote_browser tool and instructions once; history opens stay untouched", async () => {
  const runtime = new RemoteBrowserRuntime({ runtimeDirectory: () => "unused", data: "unused" });
  const tool = createRemoteBrowserTool(runtime);
  try {
    const request = {
      agentId: "agent-1",
      workspaceId: "workspace",
      provider: "claude",
      cwd: "/tmp",
      reason: "create",
      purpose: "interactive",
      title: null,
      background: false,
      labels: {},
      metadata: {},
      tools: [],
      env: {},
      mcpServers: {},
    } as unknown as PluginSessionOpenRequest;
    const attached = withRemoteBrowser(request, tool);
    assert.equal(attached.tools.length, 1);
    assert.equal(attached.tools[0]?.name, "remote_browser");
    assert.equal(attached.appendSystemPrompt?.length, 1);
    assert.equal(attached.appendSystemPrompt?.[0], remoteBrowserInstructions());
    const again = withRemoteBrowser(attached, tool);
    assert.equal(again.tools.length, 1);
    assert.equal(again.appendSystemPrompt?.length, 1);
    const history = withRemoteBrowser({ ...request, purpose: "history" }, tool);
    assert.equal(history.tools.length, 0);
    assert.equal(history.appendSystemPrompt, undefined);
  } finally {
    await runtime.dispose();
  }
});

test("the remote_browser tool reports a workspace-less session and tool errors as isError results", async () => {
  const runtime = new RemoteBrowserRuntime({ runtimeDirectory: () => "unused", data: "unused" });
  const tool = createRemoteBrowserTool(runtime);
  try {
    const context = { signal: new AbortController().signal } as unknown as Parameters<typeof tool.execute>[1];
    const missing = await tool.execute({ command: "status" }, {
      ...context,
      agent: { workspaceId: null } as typeof context.agent,
    });
    assert.deepEqual([missing.isError, missing.text], [true, "当前会话不在这台电脑的工作区里，无法使用远程浏览器"]);
    const failed = await tool.execute({ command: "tools" }, {
      ...context,
      agent: { workspaceId: "workspace" } as typeof context.agent,
    });
    assert.equal(failed.isError, true);
    assert.match(failed.text ?? "", /还没有打开/);
  } finally {
    await runtime.dispose();
  }
});
