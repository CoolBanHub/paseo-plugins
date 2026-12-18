const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) => {
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  module._compile(compiled.outputText, filename);
};

const { ZcodeProtocolClient } = require("../server/zcode-protocol.ts");

function clientWithReplies() {
  const client = new ZcodeProtocolClient({
    cliPath: "/mock/zcode.cjs",
    nodePath: "/mock/node",
    cwd: "/mock",
  });
  const replies = [];
  client.replyServerRequest = (id, result) => replies.push({ id, result });
  client.replyServerRequestError = (id, code, message) => replies.push({ id, error: { code, message } });
  return { client, replies };
}

test("ZCode 4.0 reply-language requests keep the ZCode default", () => {
  const { client, replies } = clientWithReplies();
  client.handleServerRequest({
    id: 7,
    method: "session/readReplyLanguage",
    params: { sessionId: "sess_1" },
  });
  assert.deepEqual(replies, [{ id: 7, result: { language: null } }]);
});

test("credential cipher requests are declined instead of returning an invalid result", () => {
  const { client, replies } = clientWithReplies();
  client.handleServerRequest({
    id: 8,
    method: "interaction/requestCredentialCipher",
    params: { requestId: "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", payload: {} },
  });
  assert.deepEqual(replies, [{
    id: 8,
    error: { code: -32603, message: "Credential cipher host is unavailable" },
  }]);
});

test("subagent runtime config requests fall back to ZCode's built-in profiles", () => {
  const { client, replies } = clientWithReplies();
  client.handleServerRequest({
    id: 9,
    method: "subagents/readRuntimeConfig",
    params: { sessionId: "sess_1" },
  });
  assert.deepEqual(replies, [{ id: 9, result: { kind: "built-in-fallback" } }]);
});

test("runtime preferences turn off ZCode's auto-resolution of unanswered questions", () => {
  // ZCode defaults it on: a question nobody answered is closed with no
  // answers five minutes after it was asked, and the model is told so.
  const { client, replies } = clientWithReplies();
  client.handleServerRequest({ id: 10, method: "session/requestRuntimePreferences", params: {} });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].result.askUserQuestionAutoResolutionEnabled, false);
});

test("handleStdout decodes multi-byte UTF-8 characters split across chunks", () => {
  const { client } = clientWithReplies();
  const events = [];
  client.onSessionEvent((event) => events.push(event));
  const text = "你好世界🚀🎉中文测试";
  const line = Buffer.from(JSON.stringify({
    method: "session/event",
    params: { type: "message.delta", sessionId: "sess_1", seq: 1, timestamp: 1, payload: { text } },
  }) + "\n", "utf8");
  // Split right in the middle of a multi-byte character.
  const emojiOffset = line.indexOf(Buffer.from("🚀", "utf8"));
  assert.ok(emojiOffset > 0);
  client.handleStdout(line.subarray(0, emojiOffset + 2));
  client.handleStdout(line.subarray(emojiOffset + 2));
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.text, text);
});

test("handleStdout ignores null and non-object JSON lines without throwing", () => {
  const logs = [];
  const client = new ZcodeProtocolClient({
    cliPath: "/mock/zcode.cjs",
    nodePath: "/mock/node",
    cwd: "/mock",
    onLog: (msg) => logs.push(msg),
  });
  const events = [];
  client.onSessionEvent((event) => events.push(event));
  assert.doesNotThrow(() => {
    client.handleStdout(Buffer.from("null\n123\n\"str\"\n[]\n", "utf8"));
  });
  assert.equal(events.length, 0);
  assert.equal(logs.filter((l) => l.includes("unparseable line")).length, 4);
});

