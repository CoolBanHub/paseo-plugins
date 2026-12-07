import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { LOCAL_CAPTURE_DIRNAME, readLocalModelCaptures } from "../server/local-capture.ts";
import {
  chatWithLocalModel,
  localModelConfig,
  probeLocalModel,
  requestLocalJson,
  stripLeadingReasoning,
  thinkingOf,
} from "../server/local-model.ts";

interface Captured {
  url?: string;
  init?: RequestInit;
  calls: number;
}

function fakeFetch(
  captured: Captured,
  respond: () => Response | Promise<Response>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    captured.calls += 1;
    captured.url = String(input);
    captured.init = init;
    return respond();
  }) as unknown as typeof fetch;
}

function completion(content: unknown, extra: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 841, completion_tokens: 251 },
      ...extra,
    }),
    { status: 200 },
  );
}

const CONFIG = { baseUrl: "http://127.0.0.1:8080/v1", apiKey: "ldc", modelId: "qwen4" };
const REQUEST = {
  config: CONFIG,
  system: "把回答改短。",
  user: "很长很长的原始回答",
  maxTokens: 4096,
  timeoutMs: 5_000,
};

describe("stripLeadingReasoning", () => {
  it("leaves a plain answer alone", () => {
    assert.equal(stripLeadingReasoning("  短版回答\n"), "短版回答");
  });

  it("removes a closed analysis block that leads the answer", () => {
    const text = "<analysis>\nThe user wants a shorter version.\n</analysis>\n\n短版回答";
    assert.equal(stripLeadingReasoning(text), "短版回答");
  });

  it("removes a leading think block, empty or not", () => {
    assert.equal(stripLeadingReasoning("<think>\n\n</think>\n短版"), "短版");
    assert.equal(stripLeadingReasoning("<think>先想一下</think>短版"), "短版");
  });

  it("removes consecutive leading blocks", () => {
    assert.equal(
      stripLeadingReasoning("<analysis>计划</analysis><think>细节</think>\n\n短版"),
      "短版",
    );
  });

  it("keeps the same words when they are part of the answer body", () => {
    const text = "模板会先输出 <analysis> 再给正文，关掉思考后偶尔仍会出现。";
    assert.equal(stripLeadingReasoning(text), text);
  });

  it("treats an unclosed leading block as no answer at all", () => {
    assert.equal(stripLeadingReasoning("<analysis>\nThe user wants"), "");
    assert.equal(stripLeadingReasoning("<think>没写完"), "");
  });
});

describe("chatWithLocalModel", () => {
  it("posts one non-streaming chat request without tools or thinking", async () => {
    const captured: Captured = { calls: 0 };
    const result = await chatWithLocalModel({ ...REQUEST, fetchImpl: fakeFetch(captured, () => completion("短版")) });
    assert.equal(result.ok, true);
    assert.equal(captured.calls, 1);
    assert.equal(captured.url, "http://127.0.0.1:8080/v1/chat/completions");
    assert.equal(captured.init?.method, "POST");
    const headers = captured.init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer ldc");
    assert.equal(headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(String(captured.init?.body)), {
      model: "qwen4",
      messages: [
        { role: "system", content: "把回答改短。" },
        { role: "user", content: "很长很长的原始回答" },
      ],
      max_tokens: 4096,
      temperature: 0.3,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    });
  });

  it("returns the answer text and token usage", async () => {
    const result = await chatWithLocalModel({
      ...REQUEST,
      fetchImpl: fakeFetch({ calls: 0 }, () => completion("  短版回答  ")),
    });
    assert.ok(result.ok);
    assert.equal(result.text, "短版回答");
    assert.equal(result.promptTokens, 841);
    assert.equal(result.completionTokens, 251);
    assert.equal(typeof result.durationMs, "number");
  });

  it("removes a reasoning block the model leaked ahead of the answer", async () => {
    const result = await chatWithLocalModel({
      ...REQUEST,
      fetchImpl: fakeFetch({ calls: 0 }, () => completion("<analysis>计划</analysis>\n\n短版")),
    });
    assert.ok(result.ok);
    assert.equal(result.text, "短版");
  });

  it("drops trailing slashes from the base URL and sends no key when there is none", async () => {
    const captured: Captured = { calls: 0 };
    await chatWithLocalModel({
      ...REQUEST,
      // Padded on purpose: settings text arrives exactly as typed.
      config: { baseUrl: " http://127.0.0.1:9000/v1// ", apiKey: " ", modelId: " m " },
      fetchImpl: fakeFetch(captured, () => completion("ok")),
    });
    assert.equal(captured.url, "http://127.0.0.1:9000/v1/chat/completions");
    assert.equal((captured.init?.headers as Record<string, string>).Authorization, undefined);
    assert.equal(JSON.parse(String(captured.init?.body)).model, "m");
  });

  it("names an auth failure", async () => {
    const result = await chatWithLocalModel({
      ...REQUEST,
      fetchImpl: fakeFetch({ calls: 0 }, () => new Response('{"error":"unauthorized"}', { status: 401 })),
    });
    assert.ok(!result.ok);
    assert.match(result.reason, /鉴权失败.*API Key/);
  });

  it("names an engine that is not ready", async () => {
    const result = await chatWithLocalModel({
      ...REQUEST,
      fetchImpl: fakeFetch({ calls: 0 }, () => new Response("", { status: 503 })),
    });
    assert.ok(!result.ok);
    assert.match(result.reason, /未就绪/);
  });

  it("reports an answer that hit max_tokens instead of returning half of it", async () => {
    const result = await chatWithLocalModel({
      ...REQUEST,
      fetchImpl: fakeFetch({ calls: 0 }, () =>
        completion("写到一半", { choices: [{ message: { content: "写到一半" }, finish_reason: "length" }] }),
      ),
    });
    assert.ok(!result.ok);
    assert.match(result.reason, /截断/);
  });

  it("fails when the reply carries no text or is not JSON", async () => {
    const blank = await chatWithLocalModel({
      ...REQUEST,
      fetchImpl: fakeFetch({ calls: 0 }, () => completion(null)),
    });
    assert.ok(!blank.ok);
    assert.match(blank.reason, /没有文本/);

    const broken = await chatWithLocalModel({
      ...REQUEST,
      fetchImpl: fakeFetch({ calls: 0 }, () => new Response("<html>502 Bad Gateway</html>", { status: 200 })),
    });
    assert.ok(!broken.ok);
    assert.match(broken.reason, /不是合法 JSON/);
  });

  it("names a refused connection", async () => {
    const result = await chatWithLocalModel({
      ...REQUEST,
      fetchImpl: async () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
      },
    });
    assert.ok(!result.ok);
    assert.match(result.reason, /连接被拒绝/);
  });

  it("names a request that did not answer in time", async () => {
    const result = await chatWithLocalModel({
      ...REQUEST,
      fetchImpl: async () => {
        throw new DOMException("This operation was aborted", "AbortError");
      },
    });
    assert.ok(!result.ok);
    assert.match(result.reason, /5 秒内没有返回/);
  });

  it("skips the request when no endpoint or model is configured", async () => {
    const captured: Captured = { calls: 0 };
    const fetchImpl = fakeFetch(captured, () => completion("ok"));
    const noUrl = await chatWithLocalModel({ ...REQUEST, config: { ...CONFIG, baseUrl: " " }, fetchImpl });
    assert.ok(!noUrl.ok);
    assert.match(noUrl.reason, /未配置本地模型接口地址/);
    const noModel = await chatWithLocalModel({ ...REQUEST, config: { ...CONFIG, modelId: "" }, fetchImpl });
    assert.ok(!noModel.ok);
    assert.match(noModel.reason, /未配置本地模型名称/);
    assert.equal(captured.calls, 0);
  });

  it("rejects a base URL that is not an http(s) URL before sending anything", async () => {
    const captured: Captured = { calls: 0 };
    const fetchImpl = fakeFetch(captured, () => completion("ok"));
    const unparsable = await chatWithLocalModel({ ...REQUEST, config: { ...CONFIG, baseUrl: "not a url" }, fetchImpl });
    assert.match(unparsable.ok ? "" : unparsable.reason, /不是合法的 URL/);
    const otherScheme = await chatWithLocalModel({ ...REQUEST, config: { ...CONFIG, baseUrl: "ftp://127.0.0.1/v1" }, fetchImpl });
    assert.match(otherScheme.ok ? "" : otherScheme.reason, /只支持 http \/ https/);
    assert.equal(captured.calls, 0);
  });

  it("asks for constrained JSON only when asked", async () => {
    const plain: Captured = { calls: 0 };
    await chatWithLocalModel({ ...REQUEST, fetchImpl: fakeFetch(plain, () => completion("ok")) });
    assert.equal("response_format" in JSON.parse(String(plain.init?.body)), false);

    const constrained: Captured = { calls: 0 };
    await chatWithLocalModel({
      ...REQUEST,
      json: true,
      fetchImpl: fakeFetch(constrained, () => completion('{"a":1}')),
    });
    assert.deepEqual(JSON.parse(String(constrained.init?.body)).response_format, { type: "json_object" });
  });

  it("asks for reasoning only when a level is given, and names that level", async () => {
    for (const thinking of ["low", "high"] as const) {
      const captured: Captured = { calls: 0 };
      await chatWithLocalModel({ ...REQUEST, thinking, fetchImpl: fakeFetch(captured, () => completion("ok")) });
      // Qwen-family templates reject an effort beside a disabled switch, so the two travel together.
      assert.deepEqual(JSON.parse(String(captured.init?.body)).chat_template_kwargs, {
        enable_thinking: true,
        reasoning_effort: thinking,
      });
    }
  });
});

describe("requestLocalJson", () => {
  function logInto(logs: string[]) {
    return (message: string, detail?: unknown) =>
      logs.push(message + (detail === undefined ? "" : " | " + String(detail)));
  }

  it("sends one constrained request and logs the latency and usage", async () => {
    const captured: Captured = { calls: 0 };
    const logs: string[] = [];
    const result = await requestLocalJson({
      config: CONFIG,
      system: "规则",
      user: "内容",
      label: "问题分类",
      fetchImpl: fakeFetch(captured, () => completion('{"track":true}')),
      log: logInto(logs),
    });
    assert.ok(result.ok);
    assert.equal(result.text, '{"track":true}');
    const body = JSON.parse(String(captured.init?.body));
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.equal(body.max_tokens, 1024);
    assert.deepEqual(
      body.messages.map((message: { content: string }) => message.content),
      ["规则", "内容"],
    );
    assert.deepEqual(logs, ["问题分类（本地模型）：0.0s | 输入 841 · 输出 251 token"]);
  });

  it("hands the failure back for the caller to word, without logging", async () => {
    const logs: string[] = [];
    const result = await requestLocalJson({
      config: CONFIG,
      system: "规则",
      user: "内容",
      label: "问题分类",
      fetchImpl: fakeFetch({ calls: 0 }, () => new Response("", { status: 503 })),
      log: logInto(logs),
    });
    assert.ok(!result.ok);
    assert.match(result.reason, /未就绪/);
    assert.deepEqual(logs, []);
  });

  it("follows the config's effort, with room and time for the reasoning", async () => {
    const captured: Captured = { calls: 0 };
    const aborting = async () => {
      throw new DOMException("This operation was aborted", "AbortError");
    };
    const thinking: Captured = { calls: 0 };
    const slow = await requestLocalJson({
      config: { ...CONFIG, thinking: "high" },
      system: "规则",
      user: "内容",
      label: "问题分类",
      fetchImpl: fakeFetch(thinking, aborting),
    });
    assert.match(slow.ok ? "" : slow.reason, /60 秒内没有返回/);

    await requestLocalJson({
      config: { ...CONFIG, thinking: "high" },
      system: "规则",
      user: "内容",
      label: "问题分类",
      fetchImpl: fakeFetch(captured, () => completion('{"done":true}')),
    });
    const body = JSON.parse(String(captured.init?.body));
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: true, reasoning_effort: "high" });
    assert.equal(body.max_tokens, 8192);
    assert.deepEqual(body.response_format, { type: "json_object" });

    const plain: Captured = { calls: 0 };
    const fast = await requestLocalJson({
      config: CONFIG,
      system: "规则",
      user: "内容",
      label: "问题分类",
      fetchImpl: fakeFetch(plain, aborting),
    });
    assert.match(fast.ok ? "" : fast.reason, /30 秒内没有返回/);
  });
});

describe("call capture", () => {
  /** A capture directory that does not exist yet, under a fresh temporary root. */
  function captureDir(): string {
    return join(mkdtempSync(join(tmpdir(), "lark-bot-local-capture-")), "local-model-captures");
  }

  function cleanup(dir: string): void {
    rmSync(dirname(dir), { recursive: true, force: true });
  }

  const TAG = { kind: "rewrite", meta: { chatId: "oc_1", topicKey: "om_1" } } as const;
  const refused = () =>
    Promise.reject(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      }),
    );

  it("records the request and both forms of the answer of a tagged call", async () => {
    const dir = captureDir();
    try {
      const result = await chatWithLocalModel({
        ...REQUEST,
        config: { ...CONFIG, captureDir: dir },
        capture: TAG,
        fetchImpl: fakeFetch({ calls: 0 }, () => completion("<analysis>计划</analysis>\n\n短版")),
      });
      assert.ok(result.ok);
      assert.equal(result.text, "短版");
      const records = readLocalModelCaptures(join(dir, "rewrite.jsonl"));
      assert.equal(records.length, 1);
      const record = records[0]!;
      assert.deepEqual(record.meta, { chatId: "oc_1", topicKey: "om_1" });
      assert.ok(record.at <= Date.now());
      assert.deepEqual(record.request, {
        model: "qwen4",
        system: "把回答改短。",
        user: "很长很长的原始回答",
        maxTokens: 4096,
        temperature: 0.3,
        json: false,
        thinking: "off",
      });
      // The leaked reasoning block is what the pass dropped, and what an
      // evaluation of the prompt must still be able to count.
      assert.deepEqual(record.response, {
        ok: true,
        text: "短版",
        raw: "<analysis>计划</analysis>\n\n短版",
        finishReason: "stop",
        promptTokens: 841,
        completionTokens: 251,
        durationMs: result.durationMs,
      });
    } finally {
      cleanup(dir);
    }
  });

  it("records a failure with its reason, and the output a truncated answer had", async () => {
    const dir = captureDir();
    try {
      const unreachable = await chatWithLocalModel({
        ...REQUEST,
        config: { ...CONFIG, captureDir: dir },
        capture: TAG,
        fetchImpl: refused,
      });
      assert.ok(!unreachable.ok);
      const [refusedRecord] = readLocalModelCaptures(join(dir, "rewrite.jsonl"));
      assert.deepEqual(refusedRecord?.response, {
        ok: false,
        reason: unreachable.reason,
        finishReason: null,
        promptTokens: null,
        completionTokens: null,
        durationMs: refusedRecord?.response.durationMs,
      });
      assert.equal(typeof refusedRecord?.response.durationMs, "number");

      const truncated = await chatWithLocalModel({
        ...REQUEST,
        json: true,
        thinking: "low",
        config: { ...CONFIG, captureDir: dir },
        capture: { kind: "classify", meta: {} },
        fetchImpl: fakeFetch({ calls: 0 }, () =>
          completion("写到一半", {
            choices: [{ message: { content: "写到一半" }, finish_reason: "length" }],
          }),
        ),
      });
      assert.ok(!truncated.ok);
      const [cut] = readLocalModelCaptures(join(dir, "classify.jsonl"));
      assert.deepEqual(cut?.response, {
        ok: false,
        raw: "写到一半",
        finishReason: "length",
        promptTokens: 841,
        completionTokens: 251,
        durationMs: cut?.response.durationMs,
        reason: truncated.reason,
      });
      assert.deepEqual([cut?.request.json, cut?.request.thinking, cut?.request.maxTokens], [true, "low", 4096]);
    } finally {
      cleanup(dir);
    }
  });

  it("leaves nothing behind without a tag, as for the reachability probe", async () => {
    const dir = captureDir();
    try {
      const config = { ...CONFIG, captureDir: dir };
      const fetchImpl = fakeFetch({ calls: 0 }, () => completion("ok"));
      await probeLocalModel(config, { fetchImpl });
      await chatWithLocalModel({ ...REQUEST, config, fetchImpl });
      // A tag without a directory is the other half of the switch.
      await chatWithLocalModel({ ...REQUEST, capture: TAG, fetchImpl });
      assert.equal(existsSync(dir), false);
    } finally {
      cleanup(dir);
    }
  });

  it("carries the tag through the JSON pass", async () => {
    const dir = captureDir();
    try {
      await requestLocalJson({
        config: { ...CONFIG, captureDir: dir },
        system: "规则",
        user: "内容",
        label: "咨询复核",
        capture: { kind: "consult-review", meta: { chatId: "oc_1", topicKey: "om_1" } },
        fetchImpl: fakeFetch({ calls: 0 }, () => completion('{"track":true}')),
      });
      const [record] = readLocalModelCaptures(join(dir, "consult-review.jsonl"));
      assert.deepEqual(record?.meta, { chatId: "oc_1", topicKey: "om_1" });
      assert.deepEqual([record?.request.json, record?.request.maxTokens, record?.request.user], [
        true,
        1024,
        "内容",
      ]);
    } finally {
      cleanup(dir);
    }
  });

  it("never fails the call when the record cannot be written", async () => {
    const dir = captureDir();
    const original = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      // The directory's place is taken by a file.
      writeFileSync(dir, "not a directory");
      const result = await chatWithLocalModel({
        ...REQUEST,
        config: { ...CONFIG, captureDir: dir },
        capture: TAG,
        fetchImpl: fakeFetch({ calls: 0 }, () => completion("短版")),
      });
      assert.ok(result.ok);
      assert.equal(result.text, "短版");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? "", /没有记录下来/);
    } finally {
      console.warn = original;
      cleanup(dir);
    }
  });
});

describe("probeLocalModel", () => {
  it("never asks for thinking, whatever the config says", async () => {
    const captured: Captured = { calls: 0 };
    await probeLocalModel({ ...CONFIG, thinking: "high" }, {
      fetchImpl: fakeFetch(captured, () => completion("OK")),
    });
    const body = JSON.parse(String(captured.init?.body));
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    assert.equal(body.max_tokens, 8);
  });

  it("passes on any 2xx, even when the tiny answer was cut off", async () => {
    const result = await probeLocalModel(CONFIG, {
      fetchImpl: fakeFetch({ calls: 0 }, () =>
        completion("<analysis>\nThe user", { choices: [{ message: { content: "<analysis>\nThe user" }, finish_reason: "length" }] }),
      ),
    });
    assert.equal(result.ok, true);
    assert.match(result.detail, /连接正常，模型 qwen4，耗时 \d+\.\d 秒/);
  });

  it("fails with the reason the chat request would report", async () => {
    const result = await probeLocalModel(CONFIG, {
      fetchImpl: fakeFetch({ calls: 0 }, () => new Response("", { status: 401 })),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /鉴权失败/);
  });
});

describe("localModelConfig", () => {
  it("reads the four host settings unchanged", () => {
    const config = localModelConfig({
      localModelBaseUrl: CONFIG.baseUrl,
      localModelApiKey: CONFIG.apiKey,
      localModelId: CONFIG.modelId,
      localModelThinking: "low",
    });
    assert.deepEqual(config, { ...CONFIG, thinking: "low" });
    assert.equal(thinkingOf(config), "low");
    // Configs built by hand need not name an effort.
    assert.equal(thinkingOf(CONFIG), "off");
  });

  it("points the capture at the plugin data directory only while the host switched it on", () => {
    const values = {
      localModelBaseUrl: CONFIG.baseUrl,
      localModelApiKey: CONFIG.apiKey,
      localModelId: CONFIG.modelId,
      localModelThinking: "off" as const,
    };
    const dataDir = "/tmp/lark-bot-data";
    // Settings saved before v5 carry no capture switch at all.
    assert.deepEqual(localModelConfig(values, { pluginDataDir: dataDir }), { ...CONFIG, thinking: "off" });
    assert.deepEqual(localModelConfig({ ...values, localModelCapture: false }, { pluginDataDir: dataDir }), {
      ...CONFIG,
      thinking: "off",
    });
    assert.deepEqual(localModelConfig({ ...values, localModelCapture: true }), { ...CONFIG, thinking: "off" });
    assert.deepEqual(localModelConfig({ ...values, localModelCapture: true }, { pluginDataDir: dataDir }), {
      ...CONFIG,
      thinking: "off",
      captureDir: join(dataDir, LOCAL_CAPTURE_DIRNAME),
    });
  });
});
