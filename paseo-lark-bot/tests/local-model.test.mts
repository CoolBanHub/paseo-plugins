import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
});
