const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { reloadZcode, storedAgentIds } = require("../scripts/reload-zcode.cjs");

function fixture(inspection) {
  const calls = [];
  return {
    calls,
    options: {
      paseoHome: "/mock/paseo-home",
      listAgentIds: () => ["agent-zcode"],
      run: async (args) => {
        calls.push(args);
        if (args[0] !== "inspect") return { stdout: "reloaded\n" };
        if (inspection instanceof Error) throw inspection;
        return { stdout: JSON.stringify({ Id: "agent-zcode", Provider: "zcode", PendingPermissions: [], ...inspection }) };
      },
    },
  };
}

for (const status of ["running", "initializing", "unknown"]) {
  test(`reload never runs while live status is ${status}`, async () => {
    const f = fixture({ Status: status });
    await assert.rejects(reloadZcode(f.options), /Reload canceled/);
    assert.ok(f.calls.every((args) => args[0] === "inspect"));
  });
}

test("reload never runs if live inspection fails", async () => {
  const f = fixture(new Error("daemon unavailable"));
  await assert.rejects(reloadZcode(f.options), /daemon unavailable/);
  assert.ok(f.calls.every((args) => args[0] === "inspect"));
});

test("reload never interrupts an agent awaiting permission", async () => {
  const f = fixture({ Status: "idle", PendingPermissions: [{ id: "permission" }] });
  await assert.rejects(reloadZcode(f.options), /Reload canceled/);
  assert.ok(f.calls.every((args) => args[0] === "inspect"));
});

test("check mode reads live state without reloading", async () => {
  const f = fixture({ Status: "idle" });
  assert.deepEqual(await reloadZcode({ ...f.options, checkOnly: true }), { checkedAgents: 1, reloaded: false });
  assert.ok(f.calls.every((args) => args[0] === "inspect"));
});

test("idle agents permit reloading only the selected local daemon", async () => {
  const f = fixture({ Status: "idle" });
  const result = await reloadZcode(f.options);
  assert.equal(result.reloaded, true);
  assert.deepEqual(f.calls.at(-1), ["plugin", "reload", "zcode", "--home", "/mock/paseo-home"]);
});

test("reload refuses when no ZCode agents are found", async () => {
  const calls = [];
  await assert.rejects(
    reloadZcode({
      paseoHome: "/mock/paseo-home",
      listAgentIds: () => [],
      run: async (args) => {
        calls.push(args);
        return { stdout: "reloaded\n" };
      },
    }),
    /Reload canceled: no active ZCode agents found/,
  );
  assert.equal(calls.length, 0);
});

test("storedAgentIds skips archived ZCode agents", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "reload-zcode-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const wsDir = path.join(home, "agents", "ws-1");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, "a1.json"), JSON.stringify({ id: "agent-active", provider: "zcode" }));
  fs.writeFileSync(path.join(wsDir, "a2.json"), JSON.stringify({ id: "agent-archived", provider: "zcode", archivedAt: "2026-01-01T00:00:00Z" }));
  fs.writeFileSync(path.join(wsDir, "a3.json"), JSON.stringify({ id: "agent-other", provider: "claude" }));

  assert.deepEqual(storedAgentIds(home), ["agent-active"]);
});

test("inspects multiple agents with bounded concurrency", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const ids = Array.from({ length: 10 }, (_, i) => `agent-${i}`);
  const result = await reloadZcode({
    paseoHome: "/mock/paseo-home",
    checkOnly: true,
    concurrency: 3,
    listAgentIds: () => ids,
    run: async (args) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { stdout: JSON.stringify({ Id: args[1], Provider: "zcode", Status: "idle", PendingPermissions: [] }) };
    },
  });
  assert.deepEqual(result, { checkedAgents: 10, reloaded: false });
  assert.ok(maxInFlight <= 3, `expected max concurrency <= 3, got ${maxInFlight}`);
  assert.ok(maxInFlight > 1, `expected concurrent inspection, got max ${maxInFlight}`);
});

