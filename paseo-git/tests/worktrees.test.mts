import assert from "node:assert/strict";
import { test } from "node:test";
import { baseText, branchLabel, caughtUpText, changeCount, changesText, commitsAhead, rowLabel, upstreamText } from "../client/worktrees.ts";
import type { WorktreeEntry, WorktreeStatus } from "../shared/types.ts";

const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const OTHER = "0123456789abcdef0123456789abcdef01234567";
const UNBORN = "0".repeat(40);

const status = (counts: Partial<WorktreeStatus>): WorktreeStatus => {
  return { staged: 0, unstaged: 0, untracked: 0, upstream: null, ahead: null, behind: null, ...counts };
};

test("changesText：有改动说几处，干净、没读、读不到各说各的", () => {
  assert.equal(changeCount(status({ staged: 1, unstaged: 1, untracked: 1 })), 3);
  assert.equal(changesText({ status: status({ staged: 1, untracked: 2 }) }), "3 处改动未提交");
  assert.equal(changesText({ status: status({}) }), null, "干净的时候什么都不说");
  assert.equal(changesText({ status: null, prunable: true }), "目录已不存在");
  assert.equal(changesText({ status: null, prunable: false }), "读不到改动");
  assert.equal(changesText({}), null, "守护进程还在上一版：没读过，就什么都不说");
});

test("baseText / caughtUpText：相对主 worktree 的领先落后", () => {
  assert.equal(baseText({ branch: "main", ahead: 3, behind: 0 }), "领先 main 3 个提交");
  assert.equal(baseText({ branch: "main", ahead: 0, behind: 2 }), "落后 main 2 个提交");
  assert.equal(baseText({ branch: "develop", ahead: 3, behind: 2 }), "领先 develop 3 个提交，落后 2 个");
  assert.equal(baseText({ branch: null, ahead: 1, behind: 0 }), "领先主 worktree 1 个提交", "主 worktree 是分离头指针或裸仓库时没有分支名");
  assert.equal(baseText({ branch: "main", ahead: 0, behind: 0 }), null, "提交一致的时候什么都不说");
  assert.equal(baseText(null), null);
  assert.equal(baseText(undefined), null);

  assert.equal(caughtUpText({ branch: "main", ahead: 0, behind: 0 }), "main 上已经有这里的全部提交");
  assert.equal(caughtUpText({ branch: "main", ahead: 0, behind: 2 }), "main 上已经有这里的全部提交，另有 2 个提交这里还没有");
  assert.equal(caughtUpText({ branch: null, ahead: 0, behind: 0 }), "主 worktree 上已经有这里的全部提交");
  assert.equal(caughtUpText(undefined), "主 worktree 上已经有这里的全部提交");
});

test("upstreamText：与上游的领先落后，没有上游就不说", () => {
  assert.equal(upstreamText(status({ upstream: "origin/main", ahead: 2, behind: 0 })), "领先 origin/main 2 个");
  assert.equal(upstreamText(status({ upstream: "origin/main", ahead: 0, behind: 1 })), "落后 origin/main 1 个");
  assert.equal(upstreamText(status({ upstream: "origin/main", ahead: 2, behind: 1 })), "领先 origin/main 2 个、落后 origin/main 1 个");
  assert.equal(upstreamText(status({ upstream: "origin/main", ahead: 0, behind: 0 })), "与 origin/main 一致");
  assert.equal(upstreamText(status({})), null);
  assert.equal(upstreamText(null), null);
});

test("commitsAhead：按两个 HEAD 的哈希取范围，未出生的 HEAD 不取", () => {
  assert.equal(commitsAhead(HEAD, OTHER), `${HEAD}..${OTHER}`);
  assert.equal(commitsAhead(UNBORN, OTHER), OTHER, "主 worktree 还没有提交：列这个 worktree 的全部历史");
  assert.equal(commitsAhead(HEAD, UNBORN), null, "这个 worktree 还没有提交");
  assert.equal(commitsAhead(HEAD, "not-a-hash"), null);
  assert.equal(commitsAhead(HEAD, ""), null);
});

test("branchLabel：分支名、分离头指针的缩写、还没有提交", () => {
  assert.equal(branchLabel({ branch: "refs/heads/feature/x", head: HEAD }), "feature/x");
  assert.equal(branchLabel({ branch: null, head: OTHER }), `分离 ${OTHER.slice(0, 8)}`);
  assert.equal(branchLabel({ branch: null, head: UNBORN }), "还没有提交");
  assert.equal(branchLabel({ branch: "refs/heads/fresh", head: UNBORN }), "fresh", "刚建的分支还没有提交，照常显示分支名");
});

test("rowLabel：读屏听到的是这一行显示的全部内容", () => {
  const worktree: WorktreeEntry = {
    path: "/repos/demo-shop-wt",
    head: HEAD,
    branch: "refs/heads/feature/worktree-demo",
    detached: false,
    bare: false,
    isMain: false,
    status: status({ unstaged: 1, untracked: 1 }),
    base: { branch: "main", ahead: 1, behind: 0 },
    latest: { hash: HEAD, shortHash: HEAD.slice(0, 8), subject: "feat(nav): 工作树里的导航实验", date: "2026-11-16T10:00:00+08:00" },
  };
  assert.equal(
    rowLabel(worktree),
    "worktree demo-shop-wt，feature/worktree-demo，领先 main 1 个提交，2 处改动未提交，最新提交 feat(nav): 工作树里的导航实验",
  );
  // 干净、提交都在主 worktree 上：只剩名字、分支和最新提交。
  assert.equal(
    rowLabel({ ...worktree, path: "/repos/main", branch: "refs/heads/main", isMain: true, status: status({}), base: { branch: "main", ahead: 0, behind: 0 } }),
    "worktree main，main，最新提交 feat(nav): 工作树里的导航实验",
  );
  // 目录没了的：没有提交可说，说目录。
  assert.equal(rowLabel({ ...worktree, branch: null, head: UNBORN, status: null, base: null, latest: null, prunable: true }), "worktree demo-shop-wt，还没有提交，目录已不存在");
});
