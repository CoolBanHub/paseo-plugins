const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) => {
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  module._compile(compiled.outputText, filename);
};

const { parseZcodeRevert, readZcodeRevert, selectActiveBranch } = require("../server/zcode-branch.ts");

const ids = (messages) => messages.map((message) => message.info.messageId);
const message = (messageId) => ({ info: { messageId }, parts: [] });
const idOf = (entry) => entry.info.messageId;

test("the branch record is read from JSON or an object, and nothing else", () => {
  const record = { keptMessageIDs: ["m1"], branchCutAfterMessageID: "m4", targetMessageID: "m2" };
  assert.deepEqual(parseZcodeRevert(JSON.stringify(record)), record);
  assert.deepEqual(parseZcodeRevert(record), record);
  // Blank ids and other shapes are no record.
  for (const value of [null, undefined, "", "{}", "[]", "not json", 42, { keptMessageIDs: [] }]) {
    assert.equal(parseZcodeRevert(value), undefined, String(value));
  }
  assert.deepEqual(parseZcodeRevert({ keptMessageIDs: ["m1", 7, ""], targetMessageID: "m2" }), { keptMessageIDs: ["m1"], targetMessageID: "m2" });
});

test("a session without a rewind shows every message", () => {
  const all = [message("m1"), message("m2"), message("m3")];
  assert.deepEqual(selectActiveBranch(all, undefined, idOf), all);
  assert.deepEqual(selectActiveBranch(all, { branchCutAfterMessageID: "m2" }, idOf), all);
});

test("a rewind keeps its messages and those sent after the cut", () => {
  // m1 m2 | cut m4 | m5: a rewind to before m3 kept m1 m2 and cut after m4.
  const stored = ["m1", "m2", "m3", "m4", "m5"].map(message);
  const revert = { keptMessageIDs: ["m1", "m2"], branchCutAfterMessageID: "m4", targetMessageID: "m3" };
  assert.deepEqual(ids(selectActiveBranch(stored, revert, idOf)), ["m1", "m2", "m5"]);
  // Nothing kept: the conversation restarts after the cut.
  assert.deepEqual(
    ids(selectActiveBranch(stored, { ...revert, keptMessageIDs: [], targetMessageID: "m1", branchCutAfterMessageID: "m4" }, idOf)),
    ["m5"],
  );
});

test("a cut before the listed messages leaves them all on the branch", () => {
  // A replay lists the newest messages; an old cut and its kept messages lie
  // before that window, so everything in it is newer than the cut.
  const window = ["m41", "m42", "m43"].map(message);
  const revert = { keptMessageIDs: ["m3"], branchCutAfterMessageID: "m20", targetMessageID: "m5" };
  assert.deepEqual(ids(selectActiveBranch(window, revert, idOf)), ["m41", "m42", "m43"]);
  // A kept message in the window without the cut means the cut is gone: only
  // the kept messages are on the branch.
  assert.deepEqual(ids(selectActiveBranch(window, { ...revert, keptMessageIDs: ["m42"] }, idOf)), ["m42"]);
});

test("a record from before branch cuts still selects its branch", () => {
  const stored = ["m1", "m2", "m3", "m4"].map(message);
  assert.deepEqual(ids(selectActiveBranch(stored, { targetMessageID: "m3" }, idOf)), ["m1", "m2"]);
  assert.deepEqual(ids(selectActiveBranch(stored, { targetMessageID: "m3", createdMessageID: "m4" }, idOf)), ["m1", "m2", "m4"]);
  assert.deepEqual(ids(selectActiveBranch(stored, { targetMessageID: "m9" }, idOf)), ["m1", "m2", "m3", "m4"]);
});

test("messages a rewind removed stay out even without a record", () => {
  const stored = ["m1", "m2", "m3"].map(message);
  assert.deepEqual(ids(selectActiveBranch(stored, undefined, idOf, new Set(["m2"]))), ["m1", "m3"]);
  assert.deepEqual(
    ids(selectActiveBranch(stored, { keptMessageIDs: ["m1"], branchCutAfterMessageID: "m3", targetMessageID: "m2" }, idOf, new Set(["m3"]))),
    ["m1"],
  );
});

test("the branch record is read from the ZCode session store, read-only", async (t) => {
  const store = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "zcode-branch-")), "db.sqlite");
  t.after(() => fs.rmSync(path.dirname(store), { recursive: true, force: true }));
  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(store);
  database.exec("CREATE TABLE session (id text primary key, revert text)");
  const record = JSON.stringify({ keptMessageIDs: ["m1"], branchCutAfterMessageID: "m2", targetMessageID: "m3" });
  database.prepare("INSERT INTO session (id, revert) VALUES (?, ?)").run("sess_rewound", record);
  database.prepare("INSERT INTO session (id, revert) VALUES (?, ?)").run("sess_plain", null);
  database.prepare("INSERT INTO session (id, revert) VALUES (?, ?)").run("sess_odd", "not json");
  database.close();

  assert.deepEqual(await readZcodeRevert("sess_rewound", store), { keptMessageIDs: ["m1"], branchCutAfterMessageID: "m2", targetMessageID: "m3" });
  assert.equal(await readZcodeRevert("sess_plain", store), undefined);
  assert.equal(await readZcodeRevert("sess_odd", store), undefined);
  assert.equal(await readZcodeRevert("sess_missing", store), undefined);
  // A store that is not there is no record either.
  assert.equal(await readZcodeRevert("sess_rewound", path.join(path.dirname(store), "missing.sqlite")), undefined);
});
