// Manual check that a question waits for the user, against the installed ZCode:
//
//   node tests/zcode-question-live.cjs [等待秒数]
//
// It starts its own app-server and opens a session that is never persisted.
// The model asks one question. Nothing is answered for the whole wait (330
// seconds by default, past the five minutes after which ZCode's own
// auto-resolution answers in place of the user); the question is then
// answered, and what the model was given is read back.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) => {
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  module._compile(compiled.outputText, filename);
};

const { ZcodeProtocolClient, resolveNodePath, resolveZcodeCliPath } = require("../server/zcode-protocol.ts");

const waitSeconds = Number(process.argv[2] ?? 330);
if (!Number.isInteger(waitSeconds) || waitSeconds < 1) {
  console.error("用法：node tests/zcode-question-live.cjs [等待秒数，默认 330]");
  process.exit(2);
}
const cliPath = resolveZcodeCliPath();
if (!cliPath) {
  console.error("未找到 ZCode CLI：请安装 ZCode 桌面版，或把 ZCODE_CLI_PATH 指向 zcode.cjs");
  process.exit(2);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-question-live-"));
const client = new ZcodeProtocolClient({ cliPath, nodePath: resolveNodePath(), cwd: scratch });
const request = (method, params) => client.requestOk(method, params, 60_000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const answer = "稍后作出的选择";
const prompt = [
  "这是一次连通性检查。请立刻调用 AskUserQuestion 工具问我一个问题，然后停下等我的回答：",
  "header 为「等待检查」，问题为「要继续吗？」，选项两个：「继续」「停止」。",
  "不要调用别的工具，不要自己替我回答。",
].join("\n");

let sessionId;
/** When the question first reached this client, and the id it was announced under. */
let askedAt;
let questionId;
let questionCallId;
let questionText;
let reannouncements = 0;
let answerAt;
let turnEndedAt;
/** What the model was given as the answer, and when. */
let result;
const seconds = (from, to = Date.now()) => `${((to - from) / 1000).toFixed(1)} 秒`;

client.onServerRequest((serverRequest) => {
  const params = serverRequest.params ?? {};
  if (serverRequest.method !== "interaction/requestUserInput" || params.toolName !== "AskUserQuestion") return false;
  if (askedAt === undefined) {
    askedAt = Date.now();
    questionId = serverRequest.id;
    questionText = params.questions?.[0]?.question;
    console.log(`问题在第 ${seconds(startedAt)} 到达，${waitSeconds} 秒内不作答`);
  } else {
    // ZCode reannounces a waiting question under fresh ids; as the plugin
    // does, the answer goes to the first.
    reannouncements += 1;
  }
  return true;
});

client.onSessionEvent((event) => {
  const payload = event.payload ?? {};
  if (event.type === "turn.completed") turnEndedAt = Date.now();
  if (event.type !== "tool.updated") return;
  if (payload.toolName === "AskUserQuestion") questionCallId = payload.toolCallId;
  // A result event carries no tool name of its own.
  if (payload.kind === "result" && payload.toolCallId === questionCallId) {
    result = { at: Date.now(), content: String(payload.result?.content ?? "") };
  }
});

const startedAt = Date.now();
const until = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`${label}：${Math.round(timeoutMs / 1000)} 秒内没有等到`);
    await sleep(250);
  }
};

(async () => {
  try {
    const created = await request("session/create", {
      workspace: { workspacePath: scratch, workspaceKey: scratch },
      persistence: "deferred",
    });
    sessionId = created.session.sessionId;
    await request("session/lifecycle/ensureReady", { sessionId });
    await request("session/subscribe", { sessionId, deliveryKind: "desktop-continuous" });
    await request("session/setMode", { sessionId, mode: "yolo" });
    await request("session/send", { sessionId, content: prompt });
    await until(() => askedAt !== undefined || turnEndedAt !== undefined, 180_000, "模型提问");
    if (askedAt === undefined) throw new Error("这一轮已经结束，模型没有提问");

    await sleep(waitSeconds * 1000 - (Date.now() - askedAt));
    if (result) {
      console.log(`失败：没有人作答，问题在第 ${seconds(askedAt, result.at)} 被结束，期间重发 ${reannouncements} 次`);
      console.log(`模型收到：${result.content}`);
      process.exitCode = 1;
      return;
    }
    console.log(`等待 ${seconds(askedAt)} 后问题仍在等待，期间重发 ${reannouncements} 次；现在作答`);

    answerAt = Date.now();
    client.replyServerRequest(questionId, { action: "accept", content: { answers: { [questionText]: answer } } });
    await until(() => result !== undefined, 180_000, "提问结果");
    const received = result.content.includes(answer);
    console.log(`${received ? "通过" : "失败"}：等了 ${seconds(askedAt, answerAt)} 才作答，${seconds(answerAt, result.at)} 后提问结束`);
    console.log(`模型收到：${result.content}`);
    if (!received) process.exitCode = 1;
  } catch (error) {
    console.error(`失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    if (sessionId) await request("session/close", { sessionId }).catch(() => undefined);
    await client.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
})();
