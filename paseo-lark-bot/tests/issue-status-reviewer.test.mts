import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseIssueStatusReview,
  reviewIssueStatusWithModel,
} from "../server/issue-status-reviewer.ts";
import type { SessionPaseoApi, SessionRunResult } from "../server/sessions.ts";

function fakePaseo(run: () => Promise<SessionRunResult>): SessionPaseoApi {
  return {
    agents: {
      create: async () => ({
        id: "helper-review-1",
        send: async () => {},
        run,
      }),
      ref: () => {
        throw new Error("unexpected agent ref");
      },
    },
  };
}

function reviewInput(
  paseo: SessionPaseoApi,
  logs: Array<{ message: string; detail: unknown }>,
) {
  return {
    paseo,
    provider: "dsh/test-model",
    cwd: "/tmp",
    chatId: "oc_group",
    topicKey: "omt_topic_1",
    rootText: "登录后偶发闪退",
    currentStatus: "处理中",
    comments: [{ sender: "开发", text: "已修复并验证" }],
    timeoutMs: 15_000,
    log: (message: string, detail?: unknown) => logs.push({ message, detail }),
  };
}

describe("issue status review parsing", () => {
  it("reads the strict JSON and code-fenced JSON", () => {
    assert.deepEqual(
      parseIssueStatusReview('```json\n{"done":true,"summary":"已修复并验证","reason":"提出人说已上线"}\n```'),
      { done: true, summary: "已修复并验证", reason: "提出人说已上线" },
    );
    assert.deepEqual(parseIssueStatusReview('{"done":false,"summary":"","reason":"还在处理"}'), {
      done: false,
      summary: null,
      reason: "还在处理",
    });
  });

  it("rejects malformed or non-boolean results", () => {
    assert.equal(parseIssueStatusReview('{"done":"yes"}'), null);
    assert.equal(parseIssueStatusReview("not json"), null);
    assert.equal(parseIssueStatusReview(null), null);
  });
});

describe("reviewIssueStatusWithModel logging", () => {
  it("logs timeout separately instead of unparseable output", async () => {
    const logs: Array<{ message: string; detail: unknown }> = [];
    const result = await reviewIssueStatusWithModel(
      reviewInput(
        fakePaseo(async () => ({ status: "timeout", error: "deadline exceeded", lastMessage: null })),
        logs,
      ),
    );
    assert.equal(result, null);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!.message, /超时/u);
    assert.doesNotMatch(logs[0]!.message, /无法解析/u);
  });

  it("logs run errors with result.error instead of unparseable output", async () => {
    const logs: Array<{ message: string; detail: unknown }> = [];
    const result = await reviewIssueStatusWithModel(
      reviewInput(
        fakePaseo(async () => ({ status: "error", error: "429 rate limited", lastMessage: null })),
        logs,
      ),
    );
    assert.equal(result, null);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!.message, /调用失败/u);
    assert.equal(logs[0]!.detail, "429 rate limited");
    assert.doesNotMatch(logs[0]!.message, /无法解析/u);
  });

  it("logs permission blocks as call failures instead of unparseable output", async () => {
    const logs: Array<{ message: string; detail: unknown }> = [];
    const result = await reviewIssueStatusWithModel(
      reviewInput(
        fakePaseo(async () => ({ status: "permission", error: null, lastMessage: null })),
        logs,
      ),
    );
    assert.equal(result, null);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!.message, /调用失败/u);
    assert.match(String(logs[0]!.detail), /权限/u);
  });

  it("logs unparseable output when idle returns malformed or empty text", async () => {
    const malformedLogs: Array<{ message: string; detail: unknown }> = [];
    const malformed = await reviewIssueStatusWithModel(
      reviewInput(
        fakePaseo(async () => ({ status: "idle", error: null, lastMessage: "看起来应该差不多了" })),
        malformedLogs,
      ),
    );
    assert.equal(malformed, null);
    assert.equal(malformedLogs.length, 1);
    assert.match(malformedLogs[0]!.message, /无法解析/u);
    assert.equal(malformedLogs[0]!.detail, "看起来应该差不多了");

    const emptyLogs: Array<{ message: string; detail: unknown }> = [];
    const empty = await reviewIssueStatusWithModel(
      reviewInput(
        fakePaseo(async () => ({ status: "idle", error: null, lastMessage: null })),
        emptyLogs,
      ),
    );
    assert.equal(empty, null);
    assert.equal(emptyLogs.length, 1);
    assert.match(emptyLogs[0]!.message, /无法解析/u);
    assert.equal(emptyLogs[0]!.detail, "空响应");
  });

  it("logs call failure when handle.run throws", async () => {
    const logs: Array<{ message: string; detail: unknown }> = [];
    const result = await reviewIssueStatusWithModel(
      reviewInput(
        fakePaseo(async () => {
          throw new Error("socket closed");
        }),
        logs,
      ),
    );
    assert.equal(result, null);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!.message, /调用失败/u);
    assert.equal(logs[0]!.detail, "socket closed");
  });

  it("returns parsed result without error logs on valid idle output", async () => {
    const logs: Array<{ message: string; detail: unknown }> = [];
    const result = await reviewIssueStatusWithModel(
      reviewInput(
        fakePaseo(async () => ({
          status: "idle",
          error: null,
          lastMessage: '{"done":true,"summary":"已修复","reason":"开发已确认"}',
        })),
        logs,
      ),
    );
    assert.deepEqual(result, { done: true, summary: "已修复", reason: "开发已确认" });
    assert.equal(logs.length, 0);
  });
});
