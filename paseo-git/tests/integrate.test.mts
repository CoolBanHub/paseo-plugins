import assert from "node:assert/strict";
import { test } from "node:test";
import { describeDrift, integrateAction } from "../client/integrate.ts";
import type { BranchGap } from "../shared/types.ts";

const diverged: BranchGap = { upstream: "origin/main", behind: 2, ahead: 1, pullRebase: false };
const behindOnly: BranchGap = { upstream: "origin/main", behind: 3, ahead: 0, pullRebase: false };

test("describeDrift 推送被拒：先说远端多了什么，再说本地还有什么没推", () => {
  const copy = describeDrift(diverged, true);
  assert.equal(copy.title, "推送被拒绝");
  assert.equal(
    copy.message,
    "远端 origin/main 有 2 个本地没有的提交，本地另有 1 个提交未推送。需先整合远端的提交才能推送。",
  );
});

test("describeDrift 本地没有待推送的提交时只说拉取", () => {
  const copy = describeDrift(behindOnly, true);
  assert.equal(copy.title, "推送被拒绝");
  assert.equal(copy.message, "远端 origin/main 有 3 个本地没有的提交，本地没有待推送的提交，拉取后即可同步。");
});

test("describeDrift 拉取无法快进：两边的提交各说各的", () => {
  const copy = describeDrift(diverged, false);
  assert.equal(copy.title, "无法只快进");
  assert.equal(copy.message, "本地与 origin/main 分叉：本地有 1 个提交未推送，远端另有 2 个提交，无法只快进，需变基或合并。");
});

test("integrateAction 按钮写明要做什么：变基或合并，推送被拒时再接上推送", () => {
  assert.deepEqual(integrateAction(diverged, true, "rebase"), { label: "变基后推送", strategy: "rebase" });
  assert.deepEqual(integrateAction(diverged, true, "merge"), { label: "合并后推送", strategy: "merge" });
  assert.deepEqual(integrateAction(diverged, false, "rebase"), { label: "变基", strategy: "rebase" });
  assert.deepEqual(integrateAction(diverged, false, "merge"), { label: "合并", strategy: "merge" });
});

test("integrateAction 本地没有待推送的提交时无需选择：直接拉取", () => {
  assert.deepEqual(integrateAction(behindOnly, true, "merge"), { label: "拉取并推送", strategy: "rebase" });
  assert.deepEqual(integrateAction(behindOnly, false, "merge"), { label: "拉取", strategy: "rebase" });
});
