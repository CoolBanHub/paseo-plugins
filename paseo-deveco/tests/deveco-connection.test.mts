import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ProviderCatalog,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { wrapDevecoConnection } from "../server/connection.ts";

class FakeConnection implements ProviderConnection {
  readonly version = 1;
  readonly capabilities: string[] = [];
  readonly sent: ProviderInput[] = [];
  closed = false;
  private readonly listeners = new Set<(event: ProviderEvent) => void>();

  async send(input: ProviderInput): Promise<void> {
    this.sent.push(input);
  }

  onEvent(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  emit(event: ProviderEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

const catalog: ProviderCatalog = {
  models: [{ id: "deveco/GLM-5.3", label: "GLM-5.3" }],
  modes: [{ id: "build", label: "构建" }],
};

const launch = {
  command: "/tmp/deveco",
  args: ["acp"],
  env: {},
};

function catalogRequest(requestId: string, cwd?: string): ProviderInput {
  return {
    type: "catalog",
    requestId,
    ...(cwd ? { cwd } : {}),
  };
}

test("session open disables snapshots and update checks unless the user set them", async () => {
  const fake = new FakeConnection();
  const wrapped = wrapDevecoConnection(fake, {
    launch,
    catalogCacheFile: null,
    paseoHome: join(tmpdir(), "deveco-connection-test-none"),
  });
  await wrapped.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "s1",
    history: "skip",
    config: {
      cwd: "/tmp/project",
      env: { FOO: "bar" },
      mcpServers: {},
      settings: {},
      persist: true,
    },
  });
  const sent = fake.sent[0] as Extract<ProviderInput, { type: "session.open" }>;
  assert.equal(sent.config.env.FOO, "bar");
  assert.equal(sent.config.env.DEVECO_CONFIG_CONTENT, '{"snapshot":false}');
  assert.equal(sent.config.env.DEVECO_DISABLE_AUTOUPDATE, "1");
  assert.equal(sent.config.env.DEVECO_CLI_SKIP_VERSION_CHECK, "1");

  const fakeUser = new FakeConnection();
  const userWrapped = wrapDevecoConnection(fakeUser, {
    launch: { ...launch, env: { DEVECO_DISABLE_AUTOUPDATE: "0" } },
    catalogCacheFile: null,
  });
  await userWrapped.send({
    type: "session.open",
    requestId: "open-2",
    sessionId: "s2",
    history: "skip",
    config: {
      cwd: "/tmp/project",
      env: { DEVECO_CONFIG_CONTENT: '{"snapshot":true}', DEVECO_DISABLE_AUTOUPDATE: "1" },
      mcpServers: {},
      settings: {},
      persist: true,
    },
  });
  const userSent = fakeUser.sent[0] as Extract<ProviderInput, { type: "session.open" }>;
  assert.equal(userSent.config.env.DEVECO_CONFIG_CONTENT, '{"snapshot":true}');
  assert.equal(userSent.config.env.DEVECO_DISABLE_AUTOUPDATE, "1");
});

test("cached catalog answers repeated requests without spawning another process", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deveco-connection-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cacheFile = join(dir, "cache.json");
  let now = 1_000;
  const fake = new FakeConnection();
  const wrapped = wrapDevecoConnection(fake, {
    launch,
    now: () => now,
    catalogCacheFile: cacheFile,
    catalogCacheTtlMs: 10_000,
    paseoHome: dir,
  });
  const seen: ProviderEvent[] = [];
  wrapped.onEvent((event) => seen.push(event));

  await wrapped.send(catalogRequest("r1"));
  assert.equal(fake.sent.length, 1);
  fake.emit({ type: "catalog", requestId: "r1", catalog });
  assert.equal(seen.at(-1)?.type, "catalog");

  await wrapped.send(catalogRequest("r2"));
  assert.equal(fake.sent.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  const cachedEvent = seen.at(-1) as Extract<ProviderEvent, { type: "catalog" }>;
  assert.equal(cachedEvent.type, "catalog");
  assert.equal(cachedEvent.requestId, "r2");
  assert.deepEqual(cachedEvent.catalog, catalog);

  // Expiry lets the next request probe again.
  now += 10_001;
  await wrapped.send(catalogRequest("r3"));
  assert.equal(fake.sent.length, 2);

  // A second wrapper in the same Paseo home reuses the persisted catalog.
  now += 1;
  fake.emit({ type: "catalog", requestId: "r3", catalog });
  const fake2 = new FakeConnection();
  const wrapped2 = wrapDevecoConnection(fake2, {
    launch,
    now: () => now,
    catalogCacheFile: cacheFile,
    catalogCacheTtlMs: 10_000,
    paseoHome: dir,
  });
  const seen2: ProviderEvent[] = [];
  wrapped2.onEvent((event) => seen2.push(event));
  await wrapped2.send(catalogRequest("r4"));
  assert.equal(fake2.sent.length, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((seen2.at(-1) as Extract<ProviderEvent, { type: "catalog" }>).requestId, "r4");
});

test("a project config change invalidates the shared catalog cache", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deveco-connection-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, "project");
  const cacheFile = join(dir, "cache.json");
  const fake = new FakeConnection();
  const wrapped = wrapDevecoConnection(fake, {
    launch,
    catalogCacheFile: cacheFile,
    paseoHome: dir,
  });
  await wrapped.send(catalogRequest("r1", project));
  assert.equal(fake.sent.length, 1);
  fake.emit({ type: "catalog", requestId: "r1", catalog });
  await wrapped.send(catalogRequest("r2", project));
  assert.equal(fake.sent.length, 1);

  const fs = await import("node:fs");
  fs.mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "deveco.jsonc"), '{ "provider": {} }');
  await wrapped.send(catalogRequest("r3", project));
  assert.equal(fake.sent.length, 2);
});

test("usage events produce the Token 用量 row for listeners", async () => {
  const fake = new FakeConnection();
  const wrapped = wrapDevecoConnection(fake, { launch, catalogCacheFile: null });
  const seen: ProviderEvent[] = [];
  wrapped.onEvent((event) => seen.push(event));

  fake.emit({ type: "session.turn", sessionId: "s1", turnId: "t1", state: "started" });
  fake.emit({
    type: "timeline.item",
    sessionId: "s1",
    item: { type: "assistant_message", id: "m1", text: "答案" },
  });
  fake.emit({
    type: "session.usage",
    sessionId: "s1",
    turnId: "t1",
    usage: { inputTokens: 10, outputTokens: 20 },
  });
  const usageIndex = seen.findIndex((event) => event.type === "session.usage");
  const noticeIndex = seen.findIndex(
    (event) => event.type === "timeline.item" && event.item.type === "notification",
  );
  assert.ok(usageIndex >= 0);
  assert.ok(noticeIndex > usageIndex);
  assert.match(
    (seen[noticeIndex] as Extract<ProviderEvent, { type: "timeline.item" }>).item.type === "notification"
      ? ((seen[noticeIndex] as Extract<ProviderEvent, { type: "timeline.item" }>).item as { message: string }).message
      : "",
    /^Token 用量：/,
  );

  const stop = wrapped.onEvent(() => {});
  stop();
  await wrapped.close();
  assert.equal(fake.closed, true);
});
