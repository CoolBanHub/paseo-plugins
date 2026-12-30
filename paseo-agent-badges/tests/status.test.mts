import assert from "node:assert/strict";
import { test } from "node:test";
import { SHOWS_FROM, badgesOf, bucketOf, isCounted } from "../client/status.ts";
import type { AgentStatusFields, AgentTally } from "../client/status.ts";

/** An agent with every field at its plain value; a test names what differs. */
function agent(fields: Partial<AgentStatusFields> = {}): AgentStatusFields {
  return {
    status: "idle",
    requiresAttention: false,
    attentionReason: null,
    background: false,
    ...fields,
  };
}

/** A tally with every count at zero; a test names what differs. */
function tally(counts: Partial<AgentTally> = {}): AgentTally {
  return { total: 0, error: 0, waiting: 0, running: 0, unread: 0, ...counts };
}

/** What a tally draws, as `状态 计数` in the order the row shows it. */
function drawn(counts: Partial<AgentTally>): string[] {
  return badgesOf(tally(counts)).map((badge) => `${badge.bucket} ${badge.label}`);
}

test("一个普通的会话是计入的，关着的也算", () => {
  assert.equal(isCounted(agent()), true);
  assert.equal(isCounted(agent({ status: "closed" })), true);
});

test("后台助手不计入", () => {
  assert.equal(isCounted(agent({ background: true })), false);
});

test("看过和没看过的空闲会话分得开", () => {
  assert.equal(bucketOf(agent()), null, "空闲、看过：没什么可说");
  assert.equal(bucketOf(agent({ requiresAttention: true, attentionReason: "finished" })), "unread");
});

test("关着的会话跑完没人看，照样算待查看", () => {
  assert.equal(
    bucketOf(agent({ status: "closed", requiresAttention: true, attentionReason: "finished" })),
    "unread",
  );
  assert.equal(bucketOf(agent({ status: "closed" })), null, "关着、看过：没什么可说");
});

test("运行中和启动中都算运行中", () => {
  assert.equal(bucketOf(agent({ status: "running" })), "running");
  assert.equal(bucketOf(agent({ status: "initializing" })), "running");
});

test("等权限算待处理，回合还开着也算", () => {
  assert.equal(
    bucketOf(agent({ status: "running", requiresAttention: true, attentionReason: "permission" })),
    "waiting",
  );
  assert.equal(bucketOf(agent({ requiresAttention: true, attentionReason: "permission" })), "waiting");
});

test("出错压过其他状态", () => {
  assert.equal(bucketOf(agent({ status: "error" })), "error");
  assert.equal(
    bucketOf(agent({ status: "running", requiresAttention: true, attentionReason: "error" })),
    "error",
  );
  assert.equal(
    bucketOf(agent({ status: "idle", requiresAttention: true, attentionReason: "error" })),
    "error",
  );
});

test("后台助手没有归属", () => {
  assert.equal(bucketOf(agent({ background: true, status: "running" })), null);
  assert.equal(
    bucketOf(agent({ background: true, requiresAttention: true, attentionReason: "finished" })),
    null,
  );
});

test("没有 requiresAttention 的 attentionReason 不算数", () => {
  // The host always sets the two together; what this holds is that the reason alone moves nothing.
  assert.equal(bucketOf(agent({ attentionReason: "finished" })), null);
  assert.equal(bucketOf(agent({ attentionReason: "permission" })), null);
  assert.equal(bucketOf(agent({ attentionReason: "error" })), null);
});

test("一个会话同时带着几个标记时，只落最要紧的一个", () => {
  // A turn that ended in a permission request is waiting on the user, not unread.
  assert.equal(bucketOf(agent({ requiresAttention: true, attentionReason: "permission" })), "waiting");
  // A finish nobody read does not also count as running once the next turn starts.
  assert.equal(
    bucketOf(agent({ status: "running", requiresAttention: true, attentionReason: "finished" })),
    "unread",
  );
});

test("不到两个 agent 的工作区不画", () => {
  assert.equal(SHOWS_FROM, 2);
  assert.deepEqual(badgesOf(tally()), []);
  assert.deepEqual(badgesOf(tally({ total: 1, running: 1 })), []);
  assert.deepEqual(badgesOf(tally({ total: 1, unread: 1 })), []);
});

test("几个会话都看过、没在跑的工作区不画", () => {
  assert.deepEqual(badgesOf(tally({ total: 3 })), []);
});

test("没有 agent 的状态不画", () => {
  assert.deepEqual(drawn({ total: 3, running: 2, unread: 1 }), ["running 2", "unread 1"]);
  assert.deepEqual(drawn({ total: 2, unread: 2 }), ["unread 2"]);
});

test("顺序固定：运行中、待查看、待处理、出错", () => {
  assert.deepEqual(drawn({ total: 4, error: 1, waiting: 1, running: 1, unread: 1 }), [
    "running 1",
    "unread 1",
    "waiting 1",
    "error 1",
  ]);
});

test("每个徽章带着自己的图标、颜色和读屏文字", () => {
  assert.deepEqual(
    badgesOf(tally({ total: 4, error: 1, waiting: 1, running: 1, unread: 1 })).map((badge) => [
      badge.icon,
      badge.tone,
      badge.label,
      badge.accessibilityLabel,
    ]),
    [
      ["LoaderCircle", "info", "1", "运行中 1"],
      ["CircleCheck", "success", "1", "待查看 1"],
      ["Hourglass", "warning", "1", "待处理 1"],
      ["CircleAlert", "danger", "1", "出错 1"],
    ],
  );
});

test("图标名按宿主目录的拼法：帕斯卡命名", () => {
  // The host draws nothing for a name it does not know, and it knows PascalCase only.
  for (const badge of badgesOf(tally({ total: 4, error: 1, waiting: 1, running: 1, unread: 1 }))) {
    assert.match(badge.icon, /^[A-Z][A-Za-z0-9]*$/, badge.icon);
  }
});
