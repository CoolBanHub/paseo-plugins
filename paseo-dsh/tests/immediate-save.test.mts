import assert from "node:assert/strict";
import { test } from "node:test";
import { createImmediateSave } from "../client/immediateSave.ts";
import type { Settled } from "../client/immediateSave.ts";

// A save the test answers by hand.
function gate(): { promise: Promise<string>; resolve(value: string): void; reject(reason: unknown): void } {
  let resolve: (value: string) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<string>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// What the page asked for, what went out, and what it heard back.
function harness(save: (change: string, attempt: number) => Promise<string>) {
  const sent: string[] = [];
  const heard: { change: string; outcome: Settled<string> }[] = [];
  const saver = createImmediateSave<string, string>({
    save: async (change) => {
      sent.push(change);
      return save(change, sent.length);
    },
    settled: (outcome, change) => {
      heard.push({ change, outcome });
    },
  });
  return { saver, sent, heard };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("a change is saved at once, and what is stored comes back to the page", async () => {
  const page = harness(async (change) => `stored ${change}`);
  page.saver.ask("on");
  await settle();
  assert.deepEqual(page.sent, ["on"]);
  assert.deepEqual(page.heard, [{ change: "on", outcome: { ok: true, value: "stored on" } }]);
});

test("a change asked for while a save is running goes out after it, not beside it", async () => {
  const first = gate();
  const second = gate();
  let running = 0;
  let mostRunning = 0;
  const page = harness((change) => {
    running += 1;
    mostRunning = Math.max(mostRunning, running);
    return (change === "a" ? first : second).promise.then(() => {
      running -= 1;
      return `stored ${change}`;
    });
  });
  page.saver.ask("a");
  page.saver.ask("b");
  await settle();
  // `b` waits for `a`: nothing else went out, and nothing overlapped.
  assert.deepEqual(page.sent, ["a"]);
  first.resolve("x");
  await settle();
  await settle();
  assert.deepEqual(page.sent, ["a", "b"]);
  assert.equal(mostRunning, 1);
  // `a`'s reply was not passed on: `b` had been asked for by then.
  assert.deepEqual(page.heard, []);
  second.resolve("x");
  await settle();
  await settle();
  assert.equal(mostRunning, 1);
  assert.deepEqual(page.heard, [{ change: "b", outcome: { ok: true, value: "stored b" } }]);
});

test("changes asked for during one save go out as one save, the latest", async () => {
  const first = gate();
  const page = harness((change) => (change === "a" ? first.promise : Promise.resolve(`stored ${change}`)));
  page.saver.ask("a");
  page.saver.ask("b");
  page.saver.ask("c");
  page.saver.ask("d");
  await settle();
  first.resolve("x");
  await settle();
  await settle();
  // Written from the newer state, `d` carries `b` and `c`: they are not saved on their own.
  assert.deepEqual(page.sent, ["a", "d"]);
  assert.deepEqual(page.heard.map((entry) => entry.change), ["d"]);
});

test("a failed save is passed on when nothing newer is waiting", async () => {
  const page = harness(async () => {
    throw new Error("配置文件不是合法 JSON");
  });
  page.saver.ask("on");
  await settle();
  await settle();
  assert.deepEqual(page.heard, [{ change: "on", outcome: { ok: false, error: "配置文件不是合法 JSON" } }]);
});

test("a failed save with a newer change waiting is not passed on; the newer one is saved and is what the page hears", async () => {
  const first = gate();
  const page = harness((change) => (change === "a" ? first.promise : Promise.resolve(`stored ${change}`)));
  page.saver.ask("a");
  page.saver.ask("b");
  await settle();
  first.reject(new Error("disk full"));
  await settle();
  await settle();
  assert.deepEqual(page.sent, ["a", "b"]);
  // Nothing says the page must go back: `b`, which carries `a`'s change, is on its way.
  assert.deepEqual(page.heard, [{ change: "b", outcome: { ok: true, value: "stored b" } }]);
});

test("a save that fails does not keep the next change from being saved", async () => {
  let attempts = 0;
  const page = harness(async (change) => {
    attempts += 1;
    if (attempts === 1) throw new Error("busy");
    return `stored ${change}`;
  });
  page.saver.ask("a");
  await settle();
  await settle();
  page.saver.ask("b");
  await settle();
  assert.deepEqual(page.heard, [
    { change: "a", outcome: { ok: false, error: "busy" } },
    { change: "b", outcome: { ok: true, value: "stored b" } },
  ]);
});

test("a save rejected with something that is not an Error still reports why", async () => {
  const page = harness(async () => {
    throw "EACCES";
  });
  page.saver.ask("on");
  await settle();
  await settle();
  assert.deepEqual(page.heard, [{ change: "on", outcome: { ok: false, error: "EACCES" } }]);
});

test("a change asked for as a function is given the change it follows while that is still to be stored", async () => {
  const first = gate();
  const page = harness((change) => (change === "a" ? first.promise : Promise.resolve(`stored ${change}`)));
  page.saver.ask("a");
  await settle();
  const given: (string | null)[] = [];
  page.saver.ask((latest) => {
    given.push(latest);
    return `${latest}+b`;
  });
  await settle();
  first.resolve("x");
  await settle();
  await settle();
  // Made on top of `a`, not in its place: two switches pressed in a row both count.
  assert.deepEqual(given, ["a"]);
  assert.deepEqual(page.sent, ["a", "a+b"]);
});

test("once a change is stored and settled, the next one is given nothing", async () => {
  const page = harness(async (change) => `stored ${change}`);
  const given: (string | null)[] = [];
  page.saver.ask((latest) => {
    given.push(latest);
    return "a";
  });
  await settle();
  await settle();
  page.saver.ask((latest) => {
    given.push(latest);
    return "b";
  });
  await settle();
  await settle();
  assert.deepEqual(given, [null, null]);
  assert.deepEqual(page.sent, ["a", "b"]);
});
