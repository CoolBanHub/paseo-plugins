import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readLocalModelCaptures } from "../server/local-capture.ts";
import {
  DEFAULT_REWRITE_INSTRUCTION,
  NEUTRAL_REWRITE_INSTRUCTION,
  botValuesSchema,
} from "../shared/settings.ts";
import type { SessionPaseoApi, SessionWorkspaceHandle } from "../server/sessions.ts";
import {
  buildAgentRewritePrompt,
  buildLocalRewriteSystem,
  rewriteInstructionFor,
  rewriteReplyWithLocalModel,
  rewriteReplyWithModel,
  sourceLanguageRule,
} from "../server/rewrite.ts";

interface Captured {
  create?: Record<string, unknown>;
  prompt?: string;
  runOptions?: { timeoutMs?: number };
}

function fakePaseo(
  captured: Captured,
  run: () => Promise<{ lastMessage: string | null; status?: "idle" | "timeout" | "error" | "permission"; error?: string | null }>,
): SessionPaseoApi {
  return {
    agents: {
      create: async (request: Record<string, unknown>) => {
        captured.create = request;
        return {
          id: "agent-rewrite",
          send: async () => {},
          run: async (prompt: string, options?: { timeoutMs?: number }) => {
            captured.prompt = prompt;
            captured.runOptions = options;
            const extra = await run();
            return { status: extra.status ?? "idle", error: extra.error ?? null, lastMessage: extra.lastMessage };
          },
          respondToPermission: async () => {},
        };
      },
      ref: () => {
        throw new Error("unexpected ref");
      },
    },
  } as unknown as SessionPaseoApi;
}

function fakeWorkspace(
  captured: Captured,
  run: () => Promise<{ lastMessage: string | null; status?: "idle" | "timeout" | "error" | "permission"; error?: string | null }>,
): SessionWorkspaceHandle {
  return {
    id: "ws-shared",
    agents: {
      create: async (request: Record<string, unknown>) => {
        captured.create = request;
        return {
          id: "agent-rewrite",
          send: async () => {},
          run: async (prompt: string, options?: { timeoutMs?: number }) => {
            captured.prompt = prompt;
            captured.runOptions = options;
            const extra = await run();
            return { status: extra.status ?? "idle", error: extra.error ?? null, lastMessage: extra.lastMessage };
          },
          respondToPermission: async () => {},
        };
      },
    },
  } as unknown as SessionWorkspaceHandle;
}

const baseOptions = {
  provider: "claude/claude-sonnet-4",
  cwd: "/tmp/project",
  chatId: "oc_group",
  topicKey: "oc_group:om_1",
  text: "很长很长的原始回答",
  instruction: "用三句话回答",
};

describe("rewriteReplyWithModel", () => {
  it("runs a one-shot rewrite and returns the trimmed answer", async () => {
    const captured: Captured = {};
    const result = await rewriteReplyWithModel({
      ...baseOptions,
      paseo: fakePaseo(captured, async () => ({ lastMessage: "  短版回答  " })),
    });
    assert.equal(result, "短版回答");
    assert.match(captured.prompt ?? "", /用三句话回答/);
    assert.match(captured.prompt ?? "", /很长很长的原始回答/);

    const create = captured.create!;
    assert.equal((create.config as { provider?: string }).provider, "claude/claude-sonnet-4");
    assert.equal((create.labels as Record<string, string>)["lark-bot-purpose"], "rewrite");
    assert.equal(create.autoArchive, true);
    assert.equal(create.background, true);
    assert.equal(create.cwd, "/tmp/project");
    assert.equal(captured.runOptions?.timeoutMs, 90_000);
  });

  it("rides in the provided workspace instead of creating a standalone agent", async () => {
    const captured: Captured = {};
    const paseo = fakePaseo({}, async () => {
      throw new Error("standalone create must not run");
    });
    const result = await rewriteReplyWithModel({
      ...baseOptions,
      paseo,
      workspace: fakeWorkspace(captured, async () => ({ lastMessage: " 短版 " })),
    });
    assert.equal(result, "短版");
    const create = captured.create!;
    assert.equal((create.config as { provider?: string }).provider, "claude/claude-sonnet-4");
    assert.equal((create.labels as Record<string, string>)["lark-bot-purpose"], "rewrite");
    assert.equal(create.autoArchive, true);
    // Workspace-targeted creates reject background/cwd; the host takes them
    // from the workspace itself.
    assert.equal(create.background, undefined);
    assert.equal(create.cwd, undefined);
  });

  it("skips the rewrite instead of minting a workspace when none is available", async () => {
    const logs: string[] = [];
    const captured: Captured = {};
    const paseo = {
      ...fakePaseo({}, async () => {
        throw new Error("standalone create must not run");
      }),
      workspaces: {
        list: async () => ({ entries: [] }),
        ref: () => {
          throw new Error("unexpected ref");
        },
        create: async () => {
          throw new Error("unexpected workspace create");
        },
      },
    } as unknown as SessionPaseoApi;
    const result = await rewriteReplyWithModel({
      ...baseOptions,
      paseo,
      log: (message) => logs.push(message),
    });
    assert.equal(result, null);
    assert.equal(captured.create, undefined);
    assert.ok(logs.some((line) => line.includes("workspace 不可用")), logs.join("\n"));
  });

  it("falls back to the default instruction for a blank style prompt", async () => {
    const captured: Captured = {};
    const result = await rewriteReplyWithModel({
      ...baseOptions,
      instruction: "   ",
      paseo: fakePaseo(captured, async () => ({ lastMessage: "短版" })),
    });
    assert.equal(result, "短版");
    assert.match(captured.prompt ?? "", /3-5 句/);
  });

  it("keeps technical details as a default that the instruction may override", async () => {
    const captured: Captured = {};
    await rewriteReplyWithModel({
      ...baseOptions,
      instruction: "不超过 150 字，不出现代码和命令",
      paseo: fakePaseo(captured, async () => ({ lastMessage: "短版" })),
    });
    const prompt = captured.prompt ?? "";
    // The trade-off rule must exist and stay behind the instruction, so a
    // length/audience rule in the instruction wins over keep-everything.
    assert.match(prompt, /改写要求未另作取舍时/);
    assert.ok(prompt.indexOf("不超过 150 字") < prompt.indexOf("改写要求未另作取舍时"));
  });

  it("returns null when the rewrite is empty", async () => {
    const result = await rewriteReplyWithModel({
      ...baseOptions,
      paseo: fakePaseo({}, async () => ({ lastMessage: "   " })),
    });
    assert.equal(result, null);
  });

  it("returns null and logs when the rewrite turn fails", async () => {
    const logs: string[] = [];
    const result = await rewriteReplyWithModel({
      ...baseOptions,
      paseo: fakePaseo({}, async () => {
        throw new Error("provider exploded");
      }),
      log: (message) => logs.push(message),
    });
    assert.equal(result, null);
    assert.ok(logs.some((line) => line.includes("回复改写失败")), logs.join("\n"));
  });

  it("logs and returns null when the rewrite times out", async () => {
    const logs: string[] = [];
    const result = await rewriteReplyWithModel({
      ...baseOptions,
      paseo: fakePaseo({}, async () => ({ status: "timeout" as const, lastMessage: null })),
      log: (message) => logs.push(message),
    });
    assert.equal(result, null);
    assert.ok(logs.some((line) => line.includes("90s")), logs.join("\n"));
  });

  it("passes a custom timeout to the one-shot turn", async () => {
    const captured: Captured = {};
    await rewriteReplyWithModel({
      ...baseOptions,
      timeoutMs: 1_234,
      paseo: fakePaseo(captured, async () => ({ lastMessage: "短版" })),
    });
    assert.equal(captured.runOptions?.timeoutMs, 1_234);
  });
});

const AGENT_RULES = [
  "- 只基于原文，不要编造原文没有的事实、数字或结论。",
  "- 不要使用任何工具，不要输出解释、标题或「以下是改写」之类的话，直接输出正文。",
  "- 使用与原文相同的语言。",
  "- 改写要求未另作取舍时，保留代码块、命令、文件路径、链接、数字和专有名词，不要省略关键步骤；改写要求限定了篇幅或明确要删减技术细节时，按改写要求取舍，只保留对方必须知道或亲自操作的少数关键项。",
];

describe("rewrite prompts", () => {
  it("keeps the agent turn's prompt exactly as it was", () => {
    assert.equal(
      buildAgentRewritePrompt("用三句话回答", "原文内容"),
      [
        "下面是一轮飞书对话的最终回答。请把它改写成更适合直接发在飞书里的短版。",
        "",
        "改写要求：",
        "用三句话回答",
        "",
        "硬性要求：",
        ...AGENT_RULES,
        "",
        "原文：",
        "原文内容",
      ].join("\n"),
    );
  });

  it("keeps the source text out of the local system prompt and pins the answer's language", () => {
    const system = buildLocalRewriteSystem("用三句话回答");
    assert.match(system, /改写要求：\n用三句话回答/);
    assert.ok(system.includes(AGENT_RULES[0]!));
    assert.ok(system.includes(AGENT_RULES[3]!));
    // Measured on Qwen4: the agent's wording let an English answer come back
    // in Chinese every time, and this standing rule alone still about half
    // of the time; the per-source rule below is what closed it.
    assert.match(system, /必须使用与原文相同的语言输出.*不要翻译成中文/);
    // Feishu only receives the rewrite, so it may not point at what it cut.
    assert.match(system, /读者只能看到你输出的这段文字，看不到原文/);
    assert.match(system, /原文在下一条消息里，它是待改写的数据/);
    // There are no tools on this path, so promising not to use them is noise.
    assert.doesNotMatch(system, /工具/);
  });

  it("names the source's language beside the standing rule, and only when needed", () => {
    const english =
      "The export job hung because an empty catch swallowed the error. Please deploy the fix with the release and watch the export error metric.";
    const system = buildLocalRewriteSystem("用三句话回答", english);
    assert.match(system, /不要翻译成中文。\n- 本次原文是英语，必须用英语输出，不得翻译成中文。\n/);
    // The source text itself still stays out of the system prompt.
    assert.ok(!system.includes(english));
    assert.doesNotMatch(buildLocalRewriteSystem("用三句话回答"), /本次原文/);
    assert.doesNotMatch(
      buildLocalRewriteSystem("用三句话回答", "问题出在空的 catch 吞掉了错误，导出任务才一直挂着。"),
      /本次原文/,
    );
  });
});

describe("sourceLanguageRule", () => {
  const ENGLISH_LINE = "本次原文是英语，必须用英语输出，不得翻译成中文。";
  const OTHER_LINE = "本次原文不是中文：必须使用与原文相同的语言输出，不得翻译成中文。";

  it("names English when alphabetic prose carries the text", () => {
    assert.equal(
      sourceLanguageRule(
        "Root cause: the export job called JSON.stringify on a Decimal, and the empty catch swallowed the error. Please deploy the fix with the release.",
      ),
      ENGLISH_LINE,
    );
    // A quoted Chinese label does not make an English answer Chinese.
    assert.equal(
      sourceLanguageRule(
        "Click the「导出」button in the top right. The export now carries the filter you picked, and the file name says which one it was.",
      ),
      ENGLISH_LINE,
    );
  });

  it("leaves Chinese alone, even with English identifiers or a log dump in it", () => {
    const log =
      "TypeError: Cannot read properties of undefined (reading 'amount') at Row.serialize and the request was aborted by the gateway";
    assert.equal(sourceLanguageRule("问题出在空的 catch 吞掉了错误，导出任务才一直挂着。"), null);
    assert.equal(sourceLanguageRule("已修复：去掉了空的 catch，并补了回归测试。\n\n```\n" + log + "\n```"), null);
    assert.equal(
      sourceLanguageRule(
        "问题出在导出任务对 Decimal 类型的金额做序列化时抛了异常，又被空的 catch 吞掉，所以请求一直挂到网关超时才返回。" +
          "修复方式是构造行数据时先转成数字，并去掉那个空的 catch，让同类错误直接暴露出来，同时补了一条回归测试。" +
          "上线后请观察导出错误指标半小时，确认没有新的报错，再决定是否需要回滚或者继续放量。" +
          log,
      ),
      null,
    );
  });

  it("leaves Japanese alone: Qwen4 kept it without a rule", () => {
    assert.equal(
      sourceLanguageRule(
        "原因は、エクスポート処理で金額を文字列に変換した際に例外が発生し、そのエラーが握りつぶされていたためです。",
      ),
      null,
    );
  });

  it("asks for the source language, without guessing, for other Latin-script text", () => {
    assert.equal(
      sourceLanguageRule(
        "Ursache: Der Export-Job ist an einem Dezimalwert gescheitert und der Fehler wurde verschluckt. Bitte nach dem Deployment die Fehlermetrik beobachten.",
      ),
      OTHER_LINE,
    );
  });

  it("adds nothing when there is too little prose to tell", () => {
    for (const text of ["", "OK", "502 Bad Gateway", "PR #482 merged", "```ts\nconst row = { amount: 1 };\n```"]) {
      assert.equal(sourceLanguageRule(text), null, text);
    }
  });
});

describe("rewriteInstructionFor", () => {
  const binding = (patch: Record<string, unknown>) =>
    botValuesSchema.parse({ chats: [{ chatId: "oc_group", provider: "dsh", ...patch }] }).chats[0]!;

  it("prefers the dedicated rewrite instruction", () => {
    assert.equal(
      rewriteInstructionFor(
        binding({ rewriteInstruction: "不超过 150 字", rewriteIgnoreStyle: true, replyInstruction: "回复风格" }),
      ),
      "不超过 150 字",
    );
  });

  it("uses the neutral prompt when the reply style is ignored", () => {
    assert.equal(
      rewriteInstructionFor(binding({ rewriteIgnoreStyle: true, replyInstruction: "回复风格" })),
      NEUTRAL_REWRITE_INSTRUCTION,
    );
  });

  it("falls back to the reply style, then to the built-in default", () => {
    assert.equal(rewriteInstructionFor(binding({ replyInstruction: "回复风格" })), "回复风格");
    assert.equal(rewriteInstructionFor(binding({})), DEFAULT_REWRITE_INSTRUCTION);
  });
});

describe("rewriteReplyWithLocalModel", () => {
  interface HttpCall {
    url?: string;
    init?: RequestInit;
  }

  function fakeFetch(captured: HttpCall, respond: () => Response): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      captured.url = String(input);
      captured.init = init;
      return respond();
    }) as unknown as typeof fetch;
  }

  const answer = (content: string) =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 841, completion_tokens: 251 },
      }),
      { status: 200 },
    );
  const localOptions = {
    config: { baseUrl: "http://127.0.0.1:8080/v1", apiKey: "ldc", modelId: "qwen4" },
    text: "很长很长的原始回答",
    instruction: "用三句话回答",
  };

  it("sends the rules as the system prompt and the answer as the user message", async () => {
    const captured: HttpCall = {};
    const result = await rewriteReplyWithLocalModel({
      ...localOptions,
      fetchImpl: fakeFetch(captured, () => answer("短版回答")),
    });
    assert.equal(result, "短版回答");
    assert.equal(captured.url, "http://127.0.0.1:8080/v1/chat/completions");
    const body = JSON.parse(String(captured.init?.body));
    assert.equal(body.messages[0].role, "system");
    assert.match(body.messages[0].content, /用三句话回答/);
    assert.doesNotMatch(body.messages[0].content, /很长很长的原始回答/);
    assert.deepEqual(body.messages[1], { role: "user", content: "很长很长的原始回答" });
    assert.equal(body.tools, undefined);
    assert.equal(body.chat_template_kwargs.enable_thinking, false);
  });

  it("falls back to the default instruction for a blank one", async () => {
    const captured: HttpCall = {};
    await rewriteReplyWithLocalModel({
      ...localOptions,
      instruction: "   ",
      fetchImpl: fakeFetch(captured, () => answer("短版")),
    });
    const system = JSON.parse(String(captured.init?.body)).messages[0].content;
    assert.match(system, /3-5 句/);
  });

  it("names the language of an English answer in the request", async () => {
    const captured: HttpCall = {};
    const text =
      "The export job hung because an empty catch swallowed the error. Please deploy the fix with the release.";
    await rewriteReplyWithLocalModel({
      ...localOptions,
      text,
      fetchImpl: fakeFetch(captured, () => answer("The export fix is ready.")),
    });
    const body = JSON.parse(String(captured.init?.body));
    assert.match(body.messages[0].content, /本次原文是英语，必须用英语输出/);
    assert.equal(body.messages[1].content, text);
  });

  it("thinks, with a larger cap, only when the config asks for it", async () => {
    const captured: HttpCall = {};
    await rewriteReplyWithLocalModel({
      ...localOptions,
      config: { ...localOptions.config, thinking: "low" },
      fetchImpl: fakeFetch(captured, () => answer("短版")),
    });
    const thinking = JSON.parse(String(captured.init?.body));
    assert.deepEqual(thinking.chat_template_kwargs, { enable_thinking: true, reasoning_effort: "low" });
    assert.equal(thinking.max_tokens, 8192);

    const plain: HttpCall = {};
    await rewriteReplyWithLocalModel({ ...localOptions, fetchImpl: fakeFetch(plain, () => answer("短版")) });
    const body = JSON.parse(String(plain.init?.body));
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    assert.equal(body.max_tokens, 4096);
  });

  it("returns the answer without a leaked reasoning block", async () => {
    const result = await rewriteReplyWithLocalModel({
      ...localOptions,
      fetchImpl: fakeFetch({}, () => answer("<analysis>计划</analysis>\n\n短版")),
    });
    assert.equal(result, "短版");
  });

  it("logs the latency and token usage", async () => {
    const logs: string[] = [];
    await rewriteReplyWithLocalModel({
      ...localOptions,
      fetchImpl: fakeFetch({}, () => answer("短版")),
      log: (message, detail) => logs.push(message + (detail === undefined ? "" : " " + String(detail))),
    });
    assert.ok(logs.some((line) => /本地模型改写完成，耗时 \d+\.\ds/.test(line)), logs.join("\n"));
    assert.ok(logs.some((line) => line.includes("输入 841 · 输出 251 token")), logs.join("\n"));
  });

  it("returns null and logs the reason when the endpoint rejects the request", async () => {
    const logs: string[] = [];
    const result = await rewriteReplyWithLocalModel({
      ...localOptions,
      fetchImpl: fakeFetch({}, () => new Response("", { status: 503 })),
      log: (message, detail) => logs.push(message + (detail === undefined ? "" : " " + String(detail))),
    });
    assert.equal(result, null);
    assert.ok(logs.some((line) => /本地模型改写失败.*未就绪/.test(line)), logs.join("\n"));
  });

  it("aborts a request that does not answer within the timeout", async () => {
    const logs: string[] = [];
    const hanging = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as unknown as typeof fetch;
    const result = await rewriteReplyWithLocalModel({
      ...localOptions,
      timeoutMs: 200,
      fetchImpl: hanging,
      log: (message, detail) => logs.push(message + (detail === undefined ? "" : " " + String(detail))),
    });
    assert.equal(result, null);
    assert.ok(logs.some((line) => /本地模型改写失败.*秒内没有返回/.test(line)), logs.join("\n"));
  });

  it("records the rewrite with its instruction, chat and topic", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "lark-bot-rewrite-capture-")), "local-model-captures");
    try {
      await rewriteReplyWithLocalModel({
        ...localOptions,
        config: { ...localOptions.config, captureDir: dir },
        chatId: "oc_group",
        topicKey: "omt_topic_1",
        fetchImpl: fakeFetch({}, () => answer("短版回答")),
      });
      const [record] = readLocalModelCaptures(join(dir, "rewrite.jsonl"));
      assert.deepEqual(record?.meta, {
        instruction: "用三句话回答",
        chatId: "oc_group",
        topicKey: "omt_topic_1",
      });
      assert.deepEqual([record?.request.user, record?.response.text], ["很长很长的原始回答", "短版回答"]);

      // Without a chat or topic there is nothing to name; the instruction stays.
      await rewriteReplyWithLocalModel({
        ...localOptions,
        config: { ...localOptions.config, captureDir: dir },
        fetchImpl: fakeFetch({}, () => answer("短版回答")),
      });
      const [, second] = readLocalModelCaptures(join(dir, "rewrite.jsonl"));
      assert.deepEqual(second?.meta, { instruction: "用三句话回答" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when the answer is empty", async () => {
    const logs: string[] = [];
    const result = await rewriteReplyWithLocalModel({
      ...localOptions,
      fetchImpl: fakeFetch({}, () => answer("   ")),
      log: (message) => logs.push(message),
    });
    assert.equal(result, null);
    assert.ok(logs.some((line) => line.includes("返回空文本")), logs.join("\n"));
  });

  it("skips blank text without calling the endpoint", async () => {
    let calls = 0;
    const result = await rewriteReplyWithLocalModel({
      ...localOptions,
      text: "  ",
      fetchImpl: async () => {
        calls += 1;
        return answer("短版");
      },
    });
    assert.equal(result, null);
    assert.equal(calls, 0);
  });
});
