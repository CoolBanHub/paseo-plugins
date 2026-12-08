import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveRepoPath } from "../client/repos.ts";
import type { ReposResult } from "../shared/types.ts";

const alpha = "/ws/alpha";
const beta = "/ws/group/beta";
const found: ReposResult = {
  ok: true,
  error: null,
  repos: [
    { path: alpha, name: "alpha" },
    { path: beta, name: "group/beta" },
  ],
  truncated: false,
};

test("resolveRepoPath 在守护进程尚未回答时没有目标路径", () => {
  assert.equal(resolveRepoPath("/ws", null, null), null);
  assert.equal(resolveRepoPath("/ws", null, alpha), null);
});

test("resolveRepoPath 对仓库内的工作区、发现失败或出错的工作区沿用工作区目录", () => {
  const inside: ReposResult = { ok: true, error: null, repos: [], truncated: false };
  assert.equal(resolveRepoPath("/ws", inside, null), "/ws", "工作区自身在仓库内：没有可切换的仓库");
  assert.equal(resolveRepoPath("/ws", "failed", null), "/ws", "RPC 失败（如服务端尚未 reload）");
  assert.equal(resolveRepoPath("/ws", { ok: false, error: "boom", repos: [], truncated: false }, null), "/ws");
  assert.equal(resolveRepoPath("/ws", { ok: false, error: "boom", repos: found.repos, truncated: false }, alpha), "/ws");
});

test("resolveRepoPath 在仓库目录下默认选第一个，记住用户选的那个", () => {
  assert.equal(resolveRepoPath("/ws", found, null), alpha);
  assert.equal(resolveRepoPath("/ws", found, beta), beta);
});

test("resolveRepoPath 在所选仓库消失后回到第一个", () => {
  assert.equal(resolveRepoPath("/ws", found, "/ws/removed"), alpha);
});

test("resolveRepoPath 没有工作区目录时没有目标路径", () => {
  assert.equal(resolveRepoPath(null, found, alpha), null);
  assert.equal(resolveRepoPath(undefined, found, null), null);
});
