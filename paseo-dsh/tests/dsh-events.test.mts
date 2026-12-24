import test from "node:test";
import assert from "node:assert/strict";
import { DSH_EVENT_METHOD, dshEventUpdates } from "../server/dsh-events.ts";

const map = (kind: string, data: Record<string, unknown>) =>
  dshEventUpdates(DSH_EVENT_METHOD, { kind, data }, "paseo-session") ?? [];

test("model retries become warning notices", () => {
  const updates = map("llm-retry", {
    retryId: "r1",
    retry: 2,
    maxRetries: 5,
    delayMs: 3000,
    failure: { message: "rate limited" },
  });
  assert.equal(updates.length, 1);
  const update = updates[0]!;
  assert.equal(update.type, "notice");
  if (update.type === "notice") {
    assert.equal(update.notice.severity, "warning");
    assert.match(update.notice.description ?? "", /2\/5/);
    assert.match(update.notice.description ?? "", /rate limited/);
  }
});

test("compaction events become one loading item that the end completes", () => {
  // The shapes dsh 4 wrote for a `/compact` run from Paseo.
  const start = map("compaction-start", { compactionId: "c1", sourceCommandId: "cmd-1", turn: null });
  assert.deepEqual(start, [{
    type: "timeline",
    item: { type: "compaction", id: "dsh:compaction:c1", status: "loading", trigger: "manual" },
  }]);
  // Paseo closes only the newest loading row: a second one would stay on 正在压缩 forever.
  const summary = map("compaction-summary", { compactionId: "c1", sourceCommandId: "cmd-1", shadowedTokenCount: 2242 });
  assert.deepEqual(summary, []);
  const end = map("compaction-end", { compactionId: "c1", sourceCommandId: "cmd-1", turn: null });
  assert.deepEqual(end, [{
    type: "timeline",
    item: { type: "compaction", id: "dsh:compaction:c1", status: "completed", trigger: "manual", preTokens: 2242 },
  }]);
  // Settled compactions are forgotten: the same id in another session is its own.
  const elsewhere = dshEventUpdates(DSH_EVENT_METHOD, {
    kind: "compaction-start", data: { compactionId: "c1", turn: 1 },
  }, "other-session") ?? [];
  assert.deepEqual(elsewhere, [{
    type: "timeline",
    item: { type: "compaction", id: "dsh:compaction:c1", status: "loading", trigger: "auto" },
  }]);
});

test("a compaction whose start was not mirrored opens its row at the summary", () => {
  const summary = map("compaction-summary", { compactionId: "c2", shadowedTokenCount: 2000 });
  assert.deepEqual(summary, [{
    type: "timeline",
    item: { type: "compaction", id: "dsh:compaction:c2", status: "loading", trigger: "auto", preTokens: 2000 },
  }]);
  const end = map("compaction-end", { compactionId: "c2" });
  const item = end[0]?.type === "timeline" ? end[0].item : undefined;
  assert.equal(item?.type === "compaction" && item.status, "completed");
  assert.equal(item?.type === "compaction" && item.preTokens, 2000);
});

test("a failed compaction completes its row and says why", () => {
  map("compaction-start", { compactionId: "c3", turn: 1 });
  const end = map("compaction-end", { compactionId: "c3", turn: 1, error: "provider overflow" });
  assert.deepEqual(end.map((update) => update.type), ["timeline", "notice"]);
  const item = end[0]?.type === "timeline" ? end[0].item : undefined;
  assert.equal(item?.type === "compaction" && item.status, "completed");
  assert.equal(end[1]?.type === "notice" && end[1].notice.description, "provider overflow");
});

test("background jobs become shell rows with their status", () => {
  const registered = map("job-registered", {
    jobId: "j1",
    kind: "bash",
    label: "Build",
    command: "go build ./...",
    toolCall: { callId: "call-1" },
  });
  const row = registered[0]?.type === "timeline" ? registered[0].item : undefined;
  assert.equal(row?.type, "tool_call");
  if (row?.type === "tool_call") {
    assert.equal(row.status, "running");
    assert.deepEqual(row.detail, { type: "shell", command: "go build ./..." });
  }
  const settled = map("job-settled", {
    jobId: "j1",
    kind: "bash",
    label: "Build",
    command: "go build ./...",
    status: "failed",
    detail: "exit 1",
    toolCall: { callId: "call-1" },
  });
  const settledRow = settled[0]?.type === "timeline" ? settled[0].item : undefined;
  assert.equal(settledRow?.type === "tool_call" && settledRow.status, "failed");
  assert.equal(settledRow?.type === "tool_call" && settledRow.error, "exit 1");
});

test("subagent events enrich the tool row with a child session", () => {
  const start = map("subagent-start", {
    callId: "call-sub",
    childId: "child-1",
    provider: "spawn",
    label: "Review memory",
  });
  const running = start[0]?.type === "timeline" ? start[0].item : undefined;
  assert.equal(running?.type === "tool_call" && running.detail.type, "sub_agent");
  assert.equal(
    running?.type === "tool_call" && running.detail.type === "sub_agent" && running.detail.childSessionId,
    "child-1",
  );
  const end = map("subagent-end", {
    callId: "call-sub",
    childId: "child-1",
    provider: "spawn",
    label: "Review memory",
    stopReason: "completed",
    output: "done",
  });
  const finished = end[0]?.type === "timeline" ? end[0].item : undefined;
  assert.equal(finished?.type === "tool_call" && finished.status, "completed");
  assert.equal(
    finished?.type === "tool_call" && finished.detail.type === "sub_agent" && finished.detail.log,
    "done",
  );
});

test("goal changes become a stable Goal row", () => {
  const created = map("goal-change", {
    operation: "create",
    goal: { objective: "Ship the fix", phase: "active" },
  });
  const row = created[0]?.type === "timeline" ? created[0].item : undefined;
  assert.equal(row?.id, "dsh:goal");
  assert.equal(row?.type === "tool_call" && row.detail.type === "plain_text" && row.detail.text, "Ship the fix");
  const cleared = map("goal-change", { operation: "clear" });
  const clearedItem = cleared[0]?.type === "timeline" ? cleared[0].item : undefined;
  assert.equal(clearedItem?.type === "tool_call" && clearedItem.status, "completed");
});

test("a changed Skills list and the 注入 Skills switch become notices", () => {
  assert.deepEqual(map("skills-change", { seq: 3, disabled: ["lark-doc", "lark-mail"] }), [{
    type: "notice",
    notice: {
      id: "dsh:skills:paseo-session:3",
      severity: "info",
      title: "Skills",
      description: "已停用：lark-doc、lark-mail",
    },
  }]);
  // A long list is cut, and names that are not strings are left out.
  const many = map("skills-change", { seq: 4, disabled: Array.from({ length: 60 }, (_, index) => `skill-${index}`) })[0];
  const text = many?.type === "notice" ? many.notice.description ?? "" : "";
  assert.ok(text.startsWith("已停用：skill-0、skill-1、") && text.endsWith("…"));
  assert.equal(text.length, "已停用：".length + 400 + 1);
  const cleared = map("skills-change", { seq: 5, disabled: [] })[0];
  assert.equal(cleared?.type === "notice" && cleared.notice.id, "dsh:skills:paseo-session:5");
  assert.equal(cleared?.type === "notice" && cleared.notice.description, "停用的 skills 已全部恢复");

  assert.deepEqual(map("skills-inject", { enabled: false, change: 2 }), [{
    type: "notice",
    notice: {
      id: "dsh:skills-inject:paseo-session:2",
      severity: "info",
      title: "注入 Skills",
      description: "已关闭：下一步模型请求起不再提供 skills 清单和 Skill 工具",
    },
  }]);
  const on = map("skills-inject", { enabled: true })[0];
  assert.equal(on?.type === "notice" && on.notice.id, "dsh:skills-inject:paseo-session");
  assert.equal(on?.type === "notice" && on.notice.description, "已开启：下一步模型请求起恢复 skills 清单");
});

test("a Team selection becomes a notice and the task board one stable row", () => {
  assert.deepEqual(map("team-mode", { enabled: true, seq: 12 }), [{
    type: "notice",
    notice: {
      id: "dsh:team-mode:paseo-session:12",
      severity: "info",
      title: "智能体团队",
      description: "已开启：主会话与子代理共享任务板协作",
    },
  }]);
  // Without a seq (a record that carried none) the notice keeps a stable id.
  const disabled = map("team-mode", { enabled: false })[0];
  assert.equal(disabled?.type === "notice" && disabled.notice.id, "dsh:team-mode:paseo-session");
  assert.equal(disabled?.type === "notice" && disabled.notice.description, "已关闭：保留已有任务和子代理，后续步骤不再提供团队工具");

  const board = map("team-board", {
    tasks: [
      { id: "task-1", revision: 2, subject: "梳理接口", description: "", status: "completed", ownerName: "lead", blockedBy: [], writeScopes: [] },
      { id: "task-2", revision: 1, subject: "实现登录页", description: "", status: "pending", blockedBy: ["task-3"], writeScopes: ["src/auth/"] },
      { id: "task-3", revision: 3, subject: "写测试", description: "", status: "in_progress", ownerId: "owner-id", blockedBy: [], writeScopes: [] },
      "not a task",
    ],
  });
  assert.deepEqual(board, [{
    type: "timeline",
    item: {
      type: "tool_call",
      id: "dsh:team-board",
      callId: "dsh:team-board",
      name: "Team",
      status: "running",
      error: null,
      detail: {
        type: "plain_text",
        label: "任务板 · 1/3 完成",
        text: "✓ task-1 梳理接口\n○ task-2 实现登录页（等待 task-3）\n    写入 src/auth/\n● task-3 写测试\n    负责人 owner-id",
        icon: "bot",
      },
    },
  }]);

  // One task reads on a single line; a finished or emptied board settles.
  const single = map("team-board", {
    tasks: [{ id: "task-1", revision: 1, subject: "审查差异", status: "in_progress", ownerName: "reviewer", blockedBy: [], writeScopes: [] }],
  })[0];
  assert.equal(single?.type === "timeline" && single.item.type === "tool_call" && single.item.detail.type === "plain_text" && single.item.detail.text,
    "● task-1 审查差异 — reviewer");
  const finished = map("team-board", {
    tasks: [{ id: "task-1", revision: 2, subject: "审查差异", status: "completed", blockedBy: [], writeScopes: [] }],
  })[0];
  assert.equal(finished?.type === "timeline" && finished.item.type === "tool_call" && finished.item.status, "completed");
  const emptied = map("team-board", { tasks: [] })[0];
  assert.equal(emptied?.type === "timeline" && emptied.item.type === "tool_call" && emptied.item.status, "completed");
  assert.equal(
    emptied?.type === "timeline" && emptied.item.type === "tool_call" && emptied.item.detail.type === "plain_text" && emptied.item.detail.text,
    "暂无任务",
  );
});

test("question cards and command results render as timeline text and notices", () => {
  const card = map("question-card", {
    requestId: "q1",
    index: 0,
    header: "Confirm",
    question: "Proceed?",
    status: "running",
  });
  const item = card[0]?.type === "timeline" ? card[0].item : undefined;
  assert.equal(item?.type === "tool_call" && item.detail.type === "plain_text" && item.detail.label, "Confirm");
  const result = map("command-result", {
    requestId: "cmd1",
    line: "/compact",
    kind: "error",
    text: "nothing to compact",
  });
  const notice = result[0]!;
  assert.equal(notice.type, "notice");
  if (notice.type === "notice") {
    assert.equal(notice.notice.severity, "error");
    assert.equal(notice.notice.description, "nothing to compact");
  }
});

test("working-directory and plan-mode changes become notices", () => {
  const cwd = map("working-directory", { cwd: "/tmp/repo" });
  assert.equal(cwd[0]?.type, "notice");
  if (cwd[0]?.type === "notice") {
    assert.equal(cwd[0].notice.description, "/tmp/repo");
  }
  const plan = map("plan-mode", { active: true });
  assert.equal(plan[0]?.type, "notice");
  if (plan[0]?.type === "notice") {
    assert.match(plan[0].notice.description ?? "", /进入/);
  }
});

test("unknown and malformed events are ignored", () => {
  assert.equal(dshEventUpdates("session/update", {}, "s"), null);
  assert.equal(dshEventUpdates(DSH_EVENT_METHOD, null, "s"), null);
  assert.deepEqual(map("unknown", {}), []);
});

test("failed turns map their stable error code to a Chinese error row", () => {
  const updates = map("turn-end", {
    turn: 3,
    reason: { kind: "error", error: { code: "QUOTA", message: "raw provider text", status: 402 } },
  });
  assert.deepEqual(updates, [{
    type: "timeline",
    item: {
      type: "error",
      id: "dsh:turn-error:paseo-session:3",
      message: "账号额度或余额已用尽（HTTP 402）",
    },
  }]);
  const unknown = map("turn-end", {
    turn: 4,
    reason: { kind: "error", error: { message: "mystery" } },
  });
  assert.equal(unknown[0]?.type === "timeline" && unknown[0].item.type === "error" && unknown[0].item.message, "mystery");
  const completed = map("turn-end", { turn: 5, reason: { kind: "completed" } });
  assert.equal(completed.length, 0);
  const maxTokens = map("turn-end", { turn: 6, reason: { kind: "max-tokens" } });
  assert.equal((maxTokens[0] as { notice?: { title?: string } })?.notice?.title, "达到输出上限");
});

test("usage snapshots become compact info notices with decode speed", () => {
  const updates = map("usage", {
    turn: 2,
    step: 1,
    usage: { inputTokens: 1200, outputTokens: 800, cacheReadTokens: 45000, cacheWriteTokens: 500 },
    decodeMs: 4300,
  });
  const notice = updates[0];
  assert.equal((notice as { notice?: { title?: string } })?.notice?.title, "Token 用量");
  const description = (notice as { notice?: { description?: string } }).notice?.description ?? "";
  assert.match(description, /输入 1\.2k/);
  assert.match(description, /输出 800/);
  assert.match(description, /速度 186 tok\/s/);
  assert.equal(map("usage", { usage: {} }).length, 0);
});

test("decode speed needs a positive output count and decode duration", () => {
  const description = (data: Record<string, unknown>) =>
    (map("usage", data)[0] as { notice?: { description?: string } })?.notice?.description ?? "";
  assert.doesNotMatch(description({ usage: { outputTokens: 800 }, decodeMs: 0 }), /tok\/s/);
  assert.doesNotMatch(description({ usage: { outputTokens: 0 }, decodeMs: 4000 }), /tok\/s/);
  assert.doesNotMatch(description({ usage: { outputTokens: 800 } }), /tok\/s/);
  // Under ten tokens per second keeps one decimal, like dsh's own formatter.
  assert.match(description({ usage: { outputTokens: 38 }, decodeMs: 4000 }), /速度 9\.5 tok\/s/);
});

test("stream preview rows update one stable id and settle compactly", () => {
  const running = map("stream-row", { attemptId: "a1", phase: "running", text: "part one", chars: 9 });
  const item = running[0]?.type === "timeline" ? running[0].item : undefined;
  assert.equal(item?.type === "tool_call" && item.id, "dsh:stream:paseo-session:a1");
  assert.equal(item?.type === "tool_call" && item.detail.type === "plain_text" ? item.detail.label : "", "正在生成…");
  const done = map("stream-row", { attemptId: "a1", phase: "completed", text: "part one", chars: 9 });
  const doneItem = done[0]?.type === "timeline" ? done[0].item : undefined;
  assert.equal(
    doneItem?.type === "tool_call" && doneItem.detail.type === "plain_text" ? doneItem.detail.label : "",
    "已生成 9 字",
  );
});

test("question timeouts and rewind completions become notices", () => {
  const cancelled = map("question-cancelled", { requestId: "q1" });
  assert.equal((cancelled[0] as { notice?: { title?: string } })?.notice?.title, "提问已取消");
  const rewound = map("rewind-applied", { summary: "Fix the parser" });
  const description = (rewound[0] as { notice?: { description?: string } })?.notice?.description ?? "";
  assert.match(description, /Fix the parser/);
  assert.match(description, /重新打开会话/);
});

test("a mirrored prompt becomes the echo Paseo's rewind anchors on", () => {
  const updates = map("prompt-echo", { messageId: "user-11", seq: 11, text: "Fix it" });
  assert.deepEqual(updates, [{
    type: "timeline",
    item: {
      type: "user_message",
      // Marked as an echo so the provider folds it into the submitted row
      // instead of letting it render as a second copy of the prompt.
      id: "dsh:prompt:user-11",
      messageId: "user-11",
      text: "Fix it",
      revertToken: "user-11",
    },
  }]);
  assert.deepEqual(map("prompt-echo", { seq: 12, text: "no id" }), []);
});
