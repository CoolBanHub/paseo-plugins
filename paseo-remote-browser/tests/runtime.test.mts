import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { RemoteBrowserRuntime } from "../server/runtime.ts";

async function helperFixture() {
  const root = await mkdtemp(join(tmpdir(), "remote-browser-child-"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "server.mjs"), `
    import http from "node:http";
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    import { randomBytes } from "node:crypto";
    const token = randomBytes(24).toString("hex");
    const server = http.createServer((req, res) => {
      res.writeHead(req.headers["x-browser-session"] === token ? 200 : 403, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
    server.listen(0, "127.0.0.1", async () => {
      await writeFile(join(process.env.REMOTE_BROWSER_HOME, "agent-session.json"), JSON.stringify({ origin: "http://127.0.0.1:" + server.address().port, token }));
      console.log("ready");
    });
    process.on("SIGTERM", () => setTimeout(() => process.exit(0), 100));
  `);
  const runtime = new RemoteBrowserRuntime({ runtimeDirectory: () => root, data: join(root, "data") });
  const id = runtime.open(randomUUID(), "workspace");
  await runtime.request(id, "/state", "GET", undefined, null);
  return { runtime, root, id };
}

test("browser leases fence workspaces without starting a browser", async () => {
  const root = await mkdtemp(join(tmpdir(), "remote-browser-lease-"));
  const runtime = new RemoteBrowserRuntime({ runtimeDirectory: () => root, data: root });
  try {
    const viewer = randomUUID();
    const id = runtime.open(viewer, "workspace-a");
    assert.equal(runtime.open(viewer, "workspace-a"), id);
    assert.equal(runtime.open(randomUUID(), "workspace-a"), id);
    assert.equal(runtime.openForAgent("workspace-a"), id);
    assert.throws(() => runtime.open(viewer, "workspace-b"), /另一个工作区/);
    assert.throws(() => runtime.openForAgent("workspace-b"), /另一个工作区/);
    await assert.rejects(runtime.request(randomUUID(), "/state", "GET", undefined, null), /连接已结束/);
    await runtime.close(id);
    assert.notEqual(runtime.open(viewer, "workspace-a"), id);
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("a disposed runtime cannot allocate another lease", async () => {
  const runtime = new RemoteBrowserRuntime({ runtimeDirectory: () => "unused", data: "unused" });
  await runtime.dispose();
  assert.throws(() => runtime.open(randomUUID(), "workspace"));
});

test("a browser an AI session holds outlives its panels; a panel-only browser ends with its last panel", async () => {
  const root = await mkdtemp(join(tmpdir(), "remote-browser-release-"));
  const runtime = new RemoteBrowserRuntime({ runtimeDirectory: () => root, data: root });
  try {
    const a = randomUUID();
    const b = randomUUID();
    const id = runtime.open(a, "workspace");
    runtime.open(b, "workspace");
    await runtime.release(id, a);
    assert.equal(runtime.currentLease()?.id, id);
    await runtime.release(id, b);
    assert.equal(runtime.currentLease(), null);
    const held = runtime.openForAgent("workspace");
    const viewer = randomUUID();
    assert.equal(runtime.open(viewer, "workspace"), held);
    await runtime.release(held, viewer);
    assert.equal(runtime.currentLease()?.id, held);
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("overlapping runtime closes keep the browser unavailable until teardown finishes", async () => {
  const { runtime, root, id } = await helperFixture();
  try {
    const a = runtime.close(id);
    const b = runtime.close();
    const blocked = (() => {
      try {
        runtime.open(randomUUID(), "next");
        return false;
      } catch {
        return true;
      }
    })();
    await Promise.all([a, b]);
    assert.equal(blocked, true);
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("releasing a helper allows a new isolated attachment", async () => {
  const { runtime, root, id } = await helperFixture();
  try {
    await runtime.close();
    const next = runtime.open(randomUUID(), "workspace");
    assert.notEqual(next, id);
    await assert.rejects(runtime.request(id, "/state", "GET", undefined, null), /连接已结束/);
    assert.equal((await runtime.request(next, "/state", "GET", undefined, null)).status, 200);
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("JSON and binary replies share one bounded transfer size", async () => {
  const { runtime, root, id } = await helperFixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ large: "x".repeat(24 * 1024 * 1024) }), {
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  try {
    await assert.rejects(runtime.request(id, "/state", "GET", undefined, null), /超过单次传输大小/);
  } finally {
    globalThis.fetch = originalFetch;
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("the bundled runtime starts on loopback and serves the viewer through the plugin", { timeout: 20000 }, async () => {
  const pluginRoot = fileURLToPath(new URL("..", import.meta.url).toString());
  const data = await mkdtemp(join(tmpdir(), "remote-browser-real-"));
  const runtime = new RemoteBrowserRuntime({ runtimeDirectory: () => join(pluginRoot, "runtime"), data });
  try {
    const id = runtime.open(randomUUID(), "workspace");
    const state = await runtime.request(id, "/state", "GET", undefined, null);
    assert.equal(state.status, 200);
    assert.equal((state.json as { status: string }).status, "idle");
    const viewer = await runtime.request(id, "/bridge-viewer", "GET", undefined, null);
    assert.equal(viewer.status, 200);
    assert.match((viewer.json as { html: string }).html, /远程浏览器/);
    await assert.rejects(runtime.request(id, "/events", "GET", undefined, null), /不受支持/);
  } finally {
    await runtime.dispose();
    await rm(data, { recursive: true, force: true });
  }
});
