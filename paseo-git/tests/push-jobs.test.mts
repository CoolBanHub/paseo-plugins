import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PushResult, PushState } from "../shared/types";
import type { GitRun } from "../server/git-ops.ts";
import { PushJobs } from "../server/push-jobs.ts";
import { git, testRun } from "./fixture.mts";

const OK: PushResult = { ok: true, error: null, message: "已推送 1 个提交到 origin/main", needsUpstream: false, rejected: null };

/** A run that only ever names the repository root, so that no git is run where the push stands in. */
const rootRun: GitRun = async (args) => {
  assert.deepEqual(args, ["rev-parse", "--show-toplevel"]);
  return "/repo\n";
};

/** A push that goes on until `end` is called with how it came out; says how many were started. */
function pendingPush() {
  const started: { setUpstream: boolean }[] = [];
  let end!: (result: PushResult) => void;
  const push = (_run: GitRun, _cwd: string, setUpstream: boolean) => {
    started.push({ setUpstream });
    return new Promise<PushResult>((resolve) => {
      end = resolve;
    });
  };
  return { started, push, end: (result: PushResult) => end(result) };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Asks until the push has ended; fails the test if it has not within ten seconds. */
async function ended(jobs: PushJobs, cwd: string): Promise<PushState> {
  for (let waited = 0; waited < 10_000; waited += 50) {
    const state = jobs.state(cwd);
    if (!state.running) return state;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("推送十秒内没有结束");
}

test("start 立刻回答推送在进行中，不等它结束；结束后 state 说它怎么样了", async () => {
  const pending = pendingPush();
  const jobs = new PushJobs(rootRun, pending.push);
  const started = await jobs.start("/repo", false, false);
  assert.equal(started.running, true);
  assert.equal(started.result, null);
  assert.equal(typeof started.startedAt, "number");
  assert.deepEqual(jobs.state("/repo"), { running: true, startedAt: started.startedAt, result: null });
  assert.deepEqual(pending.started, [{ setUpstream: false }]);

  pending.end(OK);
  await tick();
  assert.deepEqual(jobs.state("/repo"), { running: false, startedAt: started.startedAt, result: OK });
});

test("推送还在进行时再推一次：并入正在跑的那个，不另起一个；结束后再推才是新的一次", async () => {
  const pending = pendingPush();
  const jobs = new PushJobs(rootRun, pending.push);
  const first = await jobs.start("/repo", false, false);
  assert.equal(await jobs.start("/repo", true, false), first);
  assert.equal(pending.started.length, 1);

  pending.end(OK);
  await tick();
  await jobs.start("/repo", true, false);
  assert.deepEqual(pending.started, [{ setUpstream: false }, { setUpstream: true }]);
  pending.end(OK);
  await tick();
});

test("推送自己抛了错：也算结束，结果里是那句话", async () => {
  const jobs = new PushJobs(rootRun, async () => {
    throw new Error("boom");
  });
  await jobs.start("/repo", false, false);
  await tick();
  const state = jobs.state("/repo");
  assert.equal(state.running, false);
  assert.equal(state.result?.ok, false);
  assert.equal(state.result?.error, "boom");
});

test("没推过的仓库：state 说没有在跑的，也没有结果", () => {
  const jobs = new PushJobs(rootRun, pendingPush().push);
  assert.deepEqual(jobs.state("/elsewhere"), { running: false, startedAt: null, result: null });
});

test("不是仓库的目录：start 立刻回答结束，带 git 的话，不起推送", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pushjobs-"));
  try {
    const pending = pendingPush();
    const jobs = new PushJobs(testRun, pending.push);
    const state = await jobs.start(base, false, false);
    assert.equal(state.running, false);
    assert.equal(state.result?.ok, false);
    assert.match(state.result?.error ?? "", /not a git repository/);
    assert.equal(pending.started.length, 0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "--initial-branch=main");
  await git(dir, "config", "user.name", "李四");
  await git(dir, "config", "user.email", "li@example.com");
  await git(dir, "config", "commit.gpgsign", "false");
}

async function commitAll(dir: string, message: string): Promise<string> {
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", message);
  return (await git(dir, "rev-parse", "HEAD")).trim();
}

/** A clone of a bare origin, with a pre-push hook that runs `script`. */
async function cloneWithHook(base: string, script: string): Promise<{ origin: string; clone: string }> {
  const seed = join(base, "seed");
  await initRepo(seed);
  await writeFile(join(seed, "a.txt"), "one\n", "utf8");
  await commitAll(seed, "c1");
  const origin = join(base, "origin");
  await git(base, "clone", "-q", "--bare", seed, origin);
  const clone = join(base, "clone");
  await git(base, "clone", "-q", origin, clone);
  const hook = join(clone, ".git", "hooks", "pre-push");
  await writeFile(hook, `#!/bin/sh\n${script}\n`);
  await chmod(hook, 0o755);
  return { origin, clone };
}

test("真的 git：推送前钩子要跑一会儿的推送在后台跑完，远端收到提交", { timeout: 30_000 }, async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pushjobs-"));
  try {
    const { clone } = await cloneWithHook(base, "sleep 0.5\necho 'pre-push：检查中' >&2");
    await writeFile(join(clone, "b.txt"), "new\n", "utf8");
    const head = await commitAll(clone, "本地提交");

    const jobs = new PushJobs(testRun);
    const started = await jobs.start(clone, false, false);
    assert.equal(started.running, true, "钩子还在跑，start 已经回答了");

    const state = await ended(jobs, clone);
    assert.equal(state.result?.ok, true, state.result?.error ?? "");
    assert.match(state.result?.message ?? "", /已推送 1 个提交到 origin\/main/);
    const remotes = await git(clone, "ls-remote", "--heads", "origin");
    assert.ok(remotes.includes(head), "远端收到推送的提交");
    // By the repository's root, as git names it, the same push is found as by the path it was asked for.
    assert.equal(jobs.state(await realpath(clone)).result?.ok, true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("真的 git：钩子拦下的推送，结果是钩子说的话，远端什么都没收到", { timeout: 30_000 }, async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pushjobs-"));
  try {
    const { origin, clone } = await cloneWithHook(base, "echo 'pre-push：推送被本机的推送前检查拦下了' >&2\nexit 1");
    await writeFile(join(clone, "b.txt"), "new\n", "utf8");
    const head = await commitAll(clone, "本地提交");

    const jobs = new PushJobs(testRun);
    await jobs.start(clone, false, false);
    const state = await ended(jobs, clone);
    assert.equal(state.result?.ok, false);
    assert.match(state.result?.error ?? "", /pre-push：推送被本机的推送前检查拦下了/);
    assert.notEqual((await git(origin, "rev-parse", "main")).trim(), head, "远端没有收到这次推送");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
