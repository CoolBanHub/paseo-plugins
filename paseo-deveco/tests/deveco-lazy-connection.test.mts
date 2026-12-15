import assert from "node:assert/strict";
import test from "node:test";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { createLazyDevecoConnection } from "../server/lazy-connection.ts";

class FakeConnection implements ProviderConnection {
  readonly version = 1;
  readonly capabilities: string[] = [];
  closed = false;
  readonly sent: ProviderInput[] = [];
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

const offered = [
  "prompt.message",
  "prompt.command",
  "prompt.steer",
  "session.configure",
  "permission",
  "request.cancel",
  "session.launch_wrap",
  "prompt.image",
  "session.list",
  "session.persistence",
  "session.archive",
];

const catalogInput: ProviderInput = { type: "catalog", requestId: "r1" };

test("connect returns immediately and opens the ACP connection on first send", async () => {
  let opened = 0;
  let release!: (connection: FakeConnection) => void;
  const gate = new Promise<FakeConnection>((resolve) => {
    release = resolve;
  });
  const lazy = createLazyDevecoConnection(async () => {
    opened += 1;
    return gate;
  }, offered);
  assert.equal(opened, 0);
  assert.deepEqual(lazy.capabilities, [
    "prompt.message",
    "prompt.command",
    "session.configure",
    "permission",
    "request.cancel",
    "session.launch_wrap",
    "prompt.image",
    "session.list",
    "session.persistence",
  ]);

  const first = lazy.send(catalogInput);
  const second = lazy.send({ type: "catalog", requestId: "r2" });
  await Promise.resolve();
  assert.equal(opened, 1);
  const fake = new FakeConnection();
  release(fake);
  await Promise.all([first, second]);
  assert.deepEqual(fake.sent, [catalogInput, { type: "catalog", requestId: "r2" }]);
});

test("events forward from the lazily opened connection", async () => {
  const fake = new FakeConnection();
  const lazy = createLazyDevecoConnection(async () => fake, offered);
  const seen: ProviderEvent[] = [];
  lazy.onEvent((event) => seen.push(event));
  await lazy.send(catalogInput);
  fake.emit({ type: "catalog", requestId: "r1", catalog: { models: [], modes: [] } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.type, "catalog");
});

test("closing before first use does not open a process", async () => {
  let opened = 0;
  const lazy = createLazyDevecoConnection(async () => {
    opened += 1;
    return new FakeConnection();
  }, offered);
  await lazy.close();
  assert.equal(opened, 0);
  await assert.rejects(() => lazy.send(catalogInput), /closed/);
});

test("closing while open is in flight still closes the new connection", async () => {
  let release!: (connection: FakeConnection) => void;
  const gate = new Promise<FakeConnection>((resolve) => {
    release = resolve;
  });
  const lazy = createLazyDevecoConnection(() => gate, offered);
  const pending = lazy.send(catalogInput);
  const closing = lazy.close();
  const fake = new FakeConnection();
  release(fake);
  await assert.rejects(() => pending, /closed/);
  await closing;
  assert.equal(fake.closed, true);
});

test("a failed open can be retried on the next send", async () => {
  let attempts = 0;
  const lazy = createLazyDevecoConnection(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("first open failed");
    return new FakeConnection();
  }, offered);
  await assert.rejects(() => lazy.send(catalogInput), /first open failed/);
  await lazy.send(catalogInput);
  assert.equal(attempts, 2);
});
