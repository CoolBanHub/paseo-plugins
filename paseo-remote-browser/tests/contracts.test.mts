import assert from "node:assert/strict";
import { test } from "node:test";
import { browserRuntimePath } from "../shared/contracts.ts";
import { browserPoll } from "../client/poll.ts";

test("browser proxy cannot address arbitrary hosts or non-browser endpoints", () => {
  for (const value of [
    "https://example.test/state",
    "//example.test/state",
    "/events",
    "/sample-api",
    "/../secret",
    "/state#secret",
  ]) {
    assert.throws(() => browserRuntimePath(value, "GET"));
  }
  assert.equal(browserRuntimePath("/poll?after=1", "GET"), "/poll?after=1");
  assert.equal(browserRuntimePath("/downloads/abc-123", "GET"), "/downloads/abc-123");
  assert.throws(() => browserRuntimePath("/tools/call", "GET"));
  assert.throws(() => browserRuntimePath("/state", "POST"));
});

test("foreground polling bounds concurrency and ignores reordered frames and replies after failure", async () => {
  let visible = false;
  let calls = 0;
  let failed = 0;
  const requests: { resolve(value: { version: number }): void; reject(error: Error): void }[] = [];
  const received: number[] = [];
  const poll = browserPoll(
    () => {
      calls++;
      return new Promise<{ version: number }>((resolve, reject) => requests.push({ resolve, reject }));
    },
    (value) => received.push(value.version),
    () => failed++,
    () => visible,
  );
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  try {
    poll.wake();
    assert.equal(calls, 0);
    visible = true;
    for (let n = 0; n < 8; n++) poll.wake();
    assert.equal(calls, 3);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(calls, 3);
    requests[1]!.resolve({ version: 2 });
    await flush();
    requests[0]!.resolve({ version: 1 });
    await flush();
    assert.deepEqual(received, [2]);
    requests[2]!.resolve({ version: 3 });
    await flush();
    assert.deepEqual(received, [2, 3]);
    poll.wake();
    poll.wake();
    requests[3]!.reject(new Error("expired"));
    await flush();
    requests[4]!.resolve({ version: 5 });
    await flush();
    assert.equal(failed, 1);
    assert.deepEqual(received, [2, 3]);
    const before = calls;
    poll.wake();
    assert.equal(calls, before);
  } finally {
    poll.stop();
  }
});
