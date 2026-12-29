import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  cleanCommitMessage,
  gitBranchRename,
  gitBranches,
  gitChanges,
  gitCherryPick,
  gitCommitCreate,
  gitConflictResolve,
  gitDiff,
  gitMerge,
  gitRecentMessages,
  gitRebase,
  gitReset,
  gitRevert,
  gitRollbackFile,
  gitSequenceAction,
  gitSequenceState,
  gitStage,
  gitStashApply,
  gitStashDrop,
  gitStashList,
  gitStashPush,
  gitUnstage,
  parseChangesBody,
  parseTrackCounts,
} from "../server/git-ops.ts";
import { formatRollbackPrompt } from "../client/format.ts";
import { git, testRun, withFixtureRepo } from "./fixture.mts";

test("parseChangesBody 拆分双状态、未跟踪与冲突", () => {
  const body = [
    "M  hello.txt\0",
    " M world.txt\0",
    "?? new.log\0",
    "UU conflicted.txt\0",
    "R  new.ts\0old.ts\0",
  ].join("");
  const entries = parseChangesBody(body);
  assert.deepEqual(
    entries.map((entry) => [entry.path, entry.status, entry.staged, entry.untracked, entry.conflict]),
    [
      ["hello.txt", "M", true, false, false],
      ["world.txt", "M", false, false, false],
      ["new.log", "?", false, true, false],
      ["conflicted.txt", "UU", false, false, true],
      ["new.ts", "R", true, false, false],
    ],
  );
  assert.equal(entries[4]?.oldPath, "old.ts");
});

test("parseTrackCounts 解析 upstream:track", () => {
  assert.deepEqual(parseTrackCounts(""), { ahead: 0, behind: 0 });
  assert.deepEqual(parseTrackCounts("ahead 2"), { ahead: 2, behind: 0 });
  assert.deepEqual(parseTrackCounts("behind 3"), { ahead: 0, behind: 3 });
  assert.deepEqual(parseTrackCounts("ahead 1, behind 4"), { ahead: 1, behind: 4 });
});

test("gitChanges 列出暂存、未暂存与未跟踪", async () => {
  await withFixtureRepo(async (repo) => {
    const result = await gitChanges(testRun, repo.root);
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.entries.map((entry) => [entry.path, entry.status, entry.staged, entry.untracked]),
      [
        ["hello.txt", "M", true, false],
        ["hello.txt", "M", false, false],
        ["untracked.log", "?", false, true],
      ],
    );
  });
});

test("gitBranches 通过 upstream:track 报告领先落后", async () => {
  await withFixtureRepo(async (repo) => {
    const result = await gitBranches(testRun, repo.root);
    assert.equal(result.ok, true);
    const main = result.locals.find((branch) => branch.shortName === "main");
    assert.ok(main);
    assert.equal(main.upstream, "origin/main");
    assert.equal(main.ahead, 3);
    assert.equal(main.behind, 0);
    const side = result.locals.find((branch) => branch.shortName === "side");
    assert.ok(side);
    assert.equal(side.upstream, null);
    assert.equal(side.ahead, null);
    // origin/HEAD 不应出现在远程列表里
    assert.equal(result.remotes.some((branch) => branch.name.endsWith("/HEAD")), false);
  });
});

test("gitStage / gitUnstage 往返", async () => {
  await withFixtureRepo(async (repo) => {
    const stage = await gitStage(testRun, repo.root, ["untracked.log"], false);
    assert.equal(stage.ok, true);
    let changes = await gitChanges(testRun, repo.root);
    assert.deepEqual(
      changes.entries.filter((entry) => entry.path === "untracked.log").map((entry) => entry.staged),
      [true],
    );

    const unstage = await gitUnstage(testRun, repo.root, ["untracked.log", "hello.txt"], false);
    assert.equal(unstage.ok, true);
    changes = await gitChanges(testRun, repo.root);
    assert.deepEqual(
      changes.entries.map((entry) => [entry.path, entry.staged, entry.untracked]),
      [
        ["hello.txt", false, false],
        ["untracked.log", false, true],
      ],
    );
  });
});

test("gitCommitCreate 勾选即提交范围，其余暂存被恢复", async () => {
  await withFixtureRepo(async (repo) => {
    const result = await gitCommitCreate(testRun, repo.root, "只提交未跟踪文件", ["untracked.log"], false);
    assert.equal(result.ok, true, result.error ?? "");

    // HEAD 只包含 untracked.log
    const show = await git(repo.root, "show", "--name-only", "--format=", "HEAD");
    assert.equal(show.trim(), "untracked.log");

    // hello.txt 的暂存修改仍在
    const changes = await gitChanges(testRun, repo.root);
    assert.deepEqual(
      changes.entries.map((entry) => [entry.path, entry.staged, entry.untracked]),
      [
        ["hello.txt", true, false],
        ["hello.txt", false, false],
      ],
    );
  });
});

test("gitCommitCreate 空提交信息被拒绝", async () => {
  await withFixtureRepo(async (repo) => {
    const result = await gitCommitCreate(testRun, repo.root, "  ", [], false);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /提交信息/);
  });
});

test("gitCommitCreate 未勾选任何文件时拒绝提交，不提交暂存区", async () => {
  await withFixtureRepo(async (repo) => {
    const headBefore = (await git(repo.root, "rev-parse", "HEAD")).trim();
    const result = await gitCommitCreate(testRun, repo.root, "不应提交暂存区", [], false);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /勾选/);
    const headAfter = (await git(repo.root, "rev-parse", "HEAD")).trim();
    assert.equal(headAfter, headBefore, "HEAD 不得前进");
    const changes = await gitChanges(testRun, repo.root);
    assert.ok(
      changes.entries.some((entry) => entry.path === "hello.txt" && entry.staged),
      "原暂存区的 hello.txt 保持不变",
    );
  });
});

test("gitCommitCreate amend 修正上一提交", async () => {
  await withFixtureRepo(async (repo) => {
    const first = await gitCommitCreate(testRun, repo.root, "提交未跟踪", ["untracked.log"], false);
    assert.equal(first.ok, true, first.error ?? "");
    const amend = await gitCommitCreate(testRun, repo.root, "提交未跟踪（修正）", [], true);
    assert.equal(amend.ok, true, amend.error ?? "");
    const subject = await git(repo.root, "log", "-1", "--format=%s");
    assert.equal(subject.trim(), "提交未跟踪（修正）");
    const files = (await git(repo.root, "show", "--name-only", "--format=", "HEAD")).trim().split("\n");
    assert.deepEqual(files, ["untracked.log"], "amend 空勾选只改提交信息，不带入未勾选的暂存文件");
  });
});

test("cleanCommitMessage 去除尾部注释与多余换行并保留正文和 trailer", () => {
  assert.equal(cleanCommitMessage("重命名 src/main.ts\n"), "重命名 src/main.ts");
  assert.equal(
    cleanCommitMessage("\r\nfeat: demo\r\n\r\n正文第一行\r\n# 正文里的标题\r\n\r\nCo-authored-by: Alice <a@example.com>\r\n# 尾部注释\r\n\r\n"),
    "feat: demo\n\n正文第一行\n# 正文里的标题\n\nCo-authored-by: Alice <a@example.com>",
  );
  assert.equal(cleanCommitMessage("#123 修复问题\n\n"), "#123 修复问题");
});

test("gitRecentMessages 返回完整提交信息，amend 保留正文与 trailer", async () => {
  await withFixtureRepo(async (repo) => {
    const full = [
      "feat: 增加登录校验",
      "",
      "补充空密码边界判断。",
      "",
      "Co-authored-by: Alice <alice@example.com>",
    ].join("\n");
    const created = await gitCommitCreate(testRun, repo.root, full, ["untracked.log"], false);
    assert.equal(created.ok, true, created.error ?? "");

    const recent = await gitRecentMessages(testRun, repo.root);
    assert.equal(recent.ok, true);
    assert.equal(recent.messages[0], full, "最近提交信息应保留完整正文与 trailer");
    assert.ok(
      recent.messages.includes("初始提交\n\n第一行的说明\n第二行"),
      "历史多行提交的正文也被完整返回",
    );

    // 模拟用户在 amend 预填基础上仅修改首行标题，正文与 trailer 原样保留
    const edited = recent.messages[0]!.replace("feat: 增加登录校验", "feat: 完善登录校验");
    const amended = await gitCommitCreate(testRun, repo.root, edited, [], true);
    assert.equal(amended.ok, true, amended.error ?? "");
    const saved = cleanCommitMessage(await git(repo.root, "log", "-1", "--format=%B"));
    assert.equal(saved, edited);
    assert.match(saved, /补充空密码边界判断。/);
    assert.match(saved, /Co-authored-by: Alice <alice@example\.com>/);
  });
});

test("gitRecentMessages 返回最近提交主题", async () => {
  await withFixtureRepo(async (repo) => {
    const result = await gitRecentMessages(testRun, repo.root);
    assert.equal(result.ok, true);
    assert.ok(result.messages.length >= 4);
    assert.equal(result.messages[0], "重命名 src/main.ts");
  });
});

test("gitDiff 四种模式取到对应补丁", async () => {
  await withFixtureRepo(async (repo) => {
    const staged = await gitDiff(testRun, repo.root, "staged", "", "hello.txt", 2000);
    assert.equal(staged.ok, true);
    assert.match(staged.text, /\+line3-staged/);
    assert.equal(staged.binary, false);

    const worktree = await gitDiff(testRun, repo.root, "worktree", "", "hello.txt", 2000);
    assert.match(worktree.text, /\+line4-worktree/);

    const head = await gitDiff(testRun, repo.root, "head", "", "hello.txt", 2000);
    assert.match(head.text, /\+line3-staged/);
    assert.match(head.text, /\+line4-worktree/);

    const commit = await gitDiff(testRun, repo.root, "commit", repo.hashes.c2!, "hello.txt", 2000);
    assert.match(commit.text, /\+line2/);

    const truncated = await gitDiff(testRun, repo.root, "head", "", "hello.txt", 3);
    assert.equal(truncated.truncated, true);
  });
});

test("gitDiff 在还没有提交的仓库里以空树为基准，不向 git 要 HEAD", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-git-unborn-"));
  try {
    await git(root, "init", "--initial-branch=main");
    await writeFile(join(root, "AGENTS.md"), "# 规范\n", "utf8");
    await writeFile(join(root, "staged.txt"), "第一行\n第二行\n", "utf8");
    await git(root, "add", "staged.txt");
    await writeFile(join(root, "staged.txt"), "第一行\n第二行\n第三行\n", "utf8");

    // 未跟踪文件在 HEAD 与索引里都没有：空差异，同有提交的仓库。
    const untracked = await gitDiff(testRun, root, "head", "", "AGENTS.md", 2000);
    assert.equal(untracked.ok, true, untracked.error ?? "");
    assert.equal(untracked.text, "");

    // 已暂存的文件对空树就是工作区里的整份内容，不是 git 的一句报错。
    const staged = await gitDiff(testRun, root, "head", "", "staged.txt", 2000);
    assert.equal(staged.ok, true, staged.error ?? "");
    assert.match(staged.text, /^\+第一行$/m);
    assert.match(staged.text, /^\+第三行$/m);

    // 其余模式照旧。
    const stagedOnly = await gitDiff(testRun, root, "staged", "", "staged.txt", 2000);
    assert.equal(stagedOnly.ok, true, stagedOnly.error ?? "");
    assert.match(stagedOnly.text, /^\+第一行$/m);
    assert.doesNotMatch(stagedOnly.text, /^\+第三行$/m);
    const worktree = await gitDiff(testRun, root, "worktree", "", "staged.txt", 2000);
    assert.equal(worktree.ok, true, worktree.error ?? "");
    assert.match(worktree.text, /^\+第三行$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("贮藏：push / list / apply / drop", async () => {
  await withFixtureRepo(async (repo) => {
    const push = await gitStashPush(testRun, repo.root, "先收起来", []);
    assert.equal(push.ok, true, push.error ?? "");
    assert.equal(push.empty, false);

    const list = await gitStashList(testRun, repo.root);
    assert.equal(list.ok, true);
    assert.equal(list.stashes.length, 1);
    assert.ok(list.stashes[0]?.subject.endsWith("先收起来"), `subject=${list.stashes[0]?.subject}`);
    assert.ok(list.stashes[0]?.files.some((file) => file.path === "hello.txt"));

    // 贮藏后工作区干净
    const changes = await gitChanges(testRun, repo.root);
    assert.deepEqual(changes.entries, []);

    const apply = await gitStashApply(testRun, repo.root, 0, true);
    assert.equal(apply.ok, true, apply.error ?? "");
    const after = await gitChanges(testRun, repo.root);
    assert.ok(after.entries.length >= 2, "改动已恢复");

    const empty = await gitStashList(testRun, repo.root);
    assert.equal(empty.stashes.length, 0, "pop 之后贮藏列表为空");
  });
});

test("贮藏只包含勾选的文件", async () => {
  await withFixtureRepo(async (repo) => {
    const push = await gitStashPush(testRun, repo.root, "只藏 hello", ["hello.txt"]);
    assert.equal(push.ok, true, push.error ?? "");
    const changes = await gitChanges(testRun, repo.root);
    assert.deepEqual(
      changes.entries.map((entry) => entry.path),
      ["untracked.log"],
      "hello.txt 的改动被贮藏，untracked.log 保留",
    );
  });
});

test("gitStashDrop 删除指定贮藏", async () => {
  await withFixtureRepo(async (repo) => {
    await gitStashPush(testRun, repo.root, "第一条", []);
    await writeFile(join(repo.root, "another.txt"), "x\n", "utf8");
    await git(repo.root, "add", "another.txt");
    await gitStashPush(testRun, repo.root, "第二条", []);
    const drop = await gitStashDrop(testRun, repo.root, 0);
    assert.equal(drop.ok, true);
    const list = await gitStashList(testRun, repo.root);
    assert.equal(list.stashes.length, 1);
    assert.ok(list.stashes[0]?.subject.endsWith("第一条"));
  });
});

/** Hard-clean the fixture's working tree so branch switches and merges can run. */
async function cleanTree(root: string): Promise<void> {
  await git(root, "reset", "-q", "--hard");
  await git(root, "clean", "-fdq");
}

test("merge 冲突：状态、解决、继续", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    await git(repo.root, "checkout", "-b", "conflict-side", repo.hashes.c1!);
    await writeFile(join(repo.root, "hello.txt"), "conflict-side\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "conflict-side 修改");

    await git(repo.root, "checkout", "main");
    await writeFile(join(repo.root, "hello.txt"), "main-side\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "main 修改");

    const merge = await gitMerge(testRun, repo.root, "conflict-side", false);
    assert.equal(merge.ok, true, merge.error ?? "");
    assert.equal(merge.conflicts, true);

    const state = await gitSequenceState(testRun, repo.root);
    assert.equal(state.kind, "merge");
    assert.equal(state.branch, "conflict-side");
    assert.deepEqual(state.conflicts, ["hello.txt"]);

    const resolve = await gitConflictResolve(testRun, repo.root, "hello.txt", "ours");
    assert.equal(resolve.ok, true, resolve.error ?? "");
    const text = await git(repo.root, "show", "HEAD:hello.txt").catch(() => "");
    void text; // content check happens via the merge below

    const proceed = await gitSequenceAction(testRun, repo.root, "merge", "continue");
    assert.equal(proceed.ok, true, proceed.error ?? "");
    const after = await gitSequenceState(testRun, repo.root);
    assert.equal(after.kind, "none");
    const subject = await git(repo.root, "log", "-1", "--format=%s");
    assert.match(subject, /main 修改|Merge/);
  });
});

/**
 * A conflict with nothing in progress — what restoring a stash (or the
 * autostash of a pull) leaves when the stashed change hits a line that moved:
 * `hello.txt` is unmerged, no merge/rebase is under way, and the stash entry stays.
 */
async function restoreConflict(root: string): Promise<string> {
  await writeFile(join(root, "hello.txt"), "stashed\n", "utf8");
  await git(root, "stash", "push", "-q", "--", "hello.txt");
  await writeFile(join(root, "hello.txt"), "upstream\n", "utf8");
  await git(root, "commit", "-qam", "同一行的另一处改动");
  const head = (await git(root, "rev-parse", "HEAD")).trim();
  await git(root, "stash", "pop").catch(() => undefined); // exits 1 and keeps the stash on a conflict
  assert.equal((await git(root, "diff", "--name-only", "--diff-filter=U")).trim(), "hello.txt");
  assert.equal((await gitSequenceState(testRun, root)).kind, "none");
  return head;
}

test("没有进行中的合并时，仍带冲突标记的文件不能直接提交；采用一方后可以", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    const head = await restoreConflict(repo.root);

    const refused = await gitCommitCreate(testRun, repo.root, "不应提交冲突标记", ["hello.txt"], false);
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /仍有未解决的冲突：hello\.txt/);
    assert.equal((await git(repo.root, "rev-parse", "HEAD")).trim(), head, "没有产生提交");
    assert.match(await readFile(join(repo.root, "hello.txt"), "utf8"), /^<<<<<<< /m, "文件原样保留");

    const resolved = await gitConflictResolve(testRun, repo.root, "hello.txt", "theirs");
    assert.equal(resolved.ok, true, resolved.error ?? "");
    const committed = await gitCommitCreate(testRun, repo.root, "采用贮藏里的改动", ["hello.txt"], false);
    assert.equal(committed.ok, true, committed.error ?? "");
    assert.equal(await git(repo.root, "show", "HEAD:hello.txt"), "stashed\n", "提交的是选定的那一方，不带标记");
  });
});

test("冲突标记已手动清掉的文件可以直接提交，提交即视为已解决", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    await restoreConflict(repo.root);
    await writeFile(join(repo.root, "hello.txt"), "by hand\n", "utf8");

    const committed = await gitCommitCreate(testRun, repo.root, "手动解决后提交", ["hello.txt"], false);
    assert.equal(committed.ok, true, committed.error ?? "");
    assert.equal(await git(repo.root, "show", "HEAD:hello.txt"), "by hand\n");
    assert.equal((await git(repo.root, "diff", "--name-only", "--diff-filter=U")).trim(), "");
  });
});

test("merge 无冲突直接完成", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    const merge = await gitMerge(testRun, repo.root, "side", false);
    assert.equal(merge.ok, true, merge.error ?? "");
    assert.equal(merge.conflicts, false);
    const state = await gitSequenceState(testRun, repo.root);
    assert.equal(state.kind, "none");
  });
});

test("rebase 冲突可中止并恢复", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    await git(repo.root, "checkout", "-b", "rb-base", repo.hashes.c1!);
    await writeFile(join(repo.root, "hello.txt"), "rb-base\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "rb-base 修改");

    await git(repo.root, "checkout", "main");
    const before = (await git(repo.root, "rev-parse", "HEAD")).trim();
    const rebase = await gitRebase(testRun, repo.root, "rb-base");
    assert.equal(rebase.ok, true, rebase.error ?? "");
    assert.equal(rebase.conflicts, true);

    const state = await gitSequenceState(testRun, repo.root);
    assert.equal(state.kind, "rebase");
    assert.equal(state.branch, "main");

    const abort = await gitSequenceAction(testRun, repo.root, "rebase", "abort");
    assert.equal(abort.ok, true, abort.error ?? "");
    const after = (await git(repo.root, "rev-parse", "HEAD")).trim();
    assert.equal(after, before, "abort 后回到原 HEAD");
  });
});

test("rebase 冲突解决：采用本方保留当前分支改动，采用对方取目标分支版本", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    await git(repo.root, "checkout", "-b", "rb-target", repo.hashes.c1!);
    await writeFile(join(repo.root, "hello.txt"), "target-branch\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "目标分支修改");

    await git(repo.root, "checkout", "-b", "rb-mine", repo.hashes.c1!);
    await writeFile(join(repo.root, "hello.txt"), "my-branch\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "我的分支修改");

    // 1) take "ours" -> should keep user's replayed commit ("my-branch")
    const rb1 = await gitRebase(testRun, repo.root, "rb-target");
    assert.equal(rb1.ok, true, rb1.error ?? "");
    assert.equal(rb1.conflicts, true);

    const keepOurs = await gitConflictResolve(testRun, repo.root, "hello.txt", "ours");
    assert.equal(keepOurs.ok, true, keepOurs.error ?? "");
    assert.equal(await readFile(join(repo.root, "hello.txt"), "utf8"), "my-branch\n");

    const done = await gitSequenceAction(testRun, repo.root, "rebase", "continue");
    assert.equal(done.ok, true, done.error ?? "");
    assert.equal(await readFile(join(repo.root, "hello.txt"), "utf8"), "my-branch\n");

    // 2) take "theirs" -> should take the target/upstream branch ("target-branch")
    await git(repo.root, "checkout", "-b", "rb-mine-2", repo.hashes.c1!);
    await writeFile(join(repo.root, "hello.txt"), "my-branch-2\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "我的分支修改 2");

    const rb2 = await gitRebase(testRun, repo.root, "rb-target");
    assert.equal(rb2.ok, true, rb2.error ?? "");
    assert.equal(rb2.conflicts, true);

    const keepTheirs = await gitConflictResolve(testRun, repo.root, "hello.txt", "theirs");
    assert.equal(keepTheirs.ok, true, keepTheirs.error ?? "");
    assert.equal(await readFile(join(repo.root, "hello.txt"), "utf8"), "target-branch\n");

    await gitSequenceAction(testRun, repo.root, "rebase", "abort");
  });
});

test("cherry-pick 冲突解决：采用本方保留当前分支，采用对方取被拣选提交", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    await git(repo.root, "checkout", "-b", "cp-src", repo.hashes.c1!);
    await writeFile(join(repo.root, "hello.txt"), "picked-commit\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "被拣选提交");
    const pickHash = (await git(repo.root, "rev-parse", "HEAD")).trim();

    await git(repo.root, "checkout", "main");
    await writeFile(join(repo.root, "hello.txt"), "current-branch\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "当前分支修改");

    // ours keeps current branch ("current-branch")
    const cp1 = await gitCherryPick(testRun, repo.root, [pickHash]);
    assert.equal(cp1.ok, true, cp1.error ?? "");
    assert.equal(cp1.conflicts, true);
    const keepOurs = await gitConflictResolve(testRun, repo.root, "hello.txt", "ours");
    assert.equal(keepOurs.ok, true, keepOurs.error ?? "");
    assert.equal(await readFile(join(repo.root, "hello.txt"), "utf8"), "current-branch\n");
    await gitSequenceAction(testRun, repo.root, "cherryPick", "abort");

    // theirs takes the picked commit ("picked-commit")
    const cp2 = await gitCherryPick(testRun, repo.root, [pickHash]);
    assert.equal(cp2.ok, true, cp2.error ?? "");
    assert.equal(cp2.conflicts, true);
    const keepTheirs = await gitConflictResolve(testRun, repo.root, "hello.txt", "theirs");
    assert.equal(keepTheirs.ok, true, keepTheirs.error ?? "");
    assert.equal(await readFile(join(repo.root, "hello.txt"), "utf8"), "picked-commit\n");
    const cont = await gitSequenceAction(testRun, repo.root, "cherryPick", "continue");
    assert.equal(cont.ok, true, cont.error ?? "");
    assert.equal(await readFile(join(repo.root, "hello.txt"), "utf8"), "picked-commit\n");
  });
});

test("cherry-pick 冲突进入拣选状态", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    await git(repo.root, "checkout", "-b", "pick-side", repo.hashes.c1!);
    await writeFile(join(repo.root, "hello.txt"), "pick-side\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    const pick = (await git(repo.root, "commit", "-m", "pick-side 修改"), (await git(repo.root, "rev-parse", "HEAD")).trim());

    await git(repo.root, "checkout", "main");
    await writeFile(join(repo.root, "hello.txt"), "main-side\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "main 修改");

    const result = await gitCherryPick(testRun, repo.root, [pick]);
    assert.equal(result.ok, true, result.error ?? "");
    assert.equal(result.conflicts, true);
    const state = await gitSequenceState(testRun, repo.root);
    assert.equal(state.kind, "cherryPick");
    assert.deepEqual(state.conflicts, ["hello.txt"]);

    const abort = await gitSequenceAction(testRun, repo.root, "cherryPick", "abort");
    assert.equal(abort.ok, true);
  });
});

test("cherry-pick 继续只暂存已解决的冲突路径，不带入工作区无关 WIP", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    await git(repo.root, "checkout", "-b", "cp-wip-src", repo.hashes.c1!);
    await writeFile(join(repo.root, "hello.txt"), "picked-version\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "拣选来源修改");
    const pickHash = (await git(repo.root, "rev-parse", "HEAD")).trim();

    await git(repo.root, "checkout", "main");
    await writeFile(join(repo.root, "hello.txt"), "main-version\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "main 修改");

    // 1) Resolved via gitConflictResolve + unrelated tracked WIP in feature.txt
    const cp1 = await gitCherryPick(testRun, repo.root, [pickHash]);
    assert.equal(cp1.ok, true, cp1.error ?? "");
    assert.equal(cp1.conflicts, true);

    await writeFile(join(repo.root, "feature.txt"), "unrelated-wip\n", "utf8");

    // Unresolved conflict markers must be rejected instead of auto-staged.
    const premature = await gitSequenceAction(testRun, repo.root, "cherryPick", "continue");
    assert.equal(premature.ok, false, "未解决冲突标记时不能继续提交");

    const resolved = await gitConflictResolve(testRun, repo.root, "hello.txt", "theirs");
    assert.equal(resolved.ok, true, resolved.error ?? "");

    const cont1 = await gitSequenceAction(testRun, repo.root, "cherryPick", "continue");
    assert.equal(cont1.ok, true, cont1.error ?? "");

    const files1 = (await git(repo.root, "show", "--name-only", "--format=", "HEAD")).trim().split("\n");
    assert.deepEqual(files1, ["hello.txt"], "拣选提交不得包含无关 WIP 文件");
    const changes1 = await gitChanges(testRun, repo.root);
    assert.deepEqual(
      changes1.entries.map((entry) => [entry.path, entry.staged]),
      [["feature.txt", false]],
      "无关 WIP 仍保留在工作区且未被暂存",
    );

    // 2) Manually edited conflict file (no markers, not yet staged) + unrelated WIP
    await git(repo.root, "reset", "--hard", "HEAD~1");
    await writeFile(join(repo.root, "feature.txt"), "unrelated-wip-2\n", "utf8");
    const cp2 = await gitCherryPick(testRun, repo.root, [pickHash]);
    assert.equal(cp2.ok, true, cp2.error ?? "");
    assert.equal(cp2.conflicts, true);

    await writeFile(join(repo.root, "hello.txt"), "manually-merged\n", "utf8");
    const cont2 = await gitSequenceAction(testRun, repo.root, "cherryPick", "continue");
    assert.equal(cont2.ok, true, cont2.error ?? "");

    const files2 = (await git(repo.root, "show", "--name-only", "--format=", "HEAD")).trim().split("\n");
    assert.deepEqual(files2, ["hello.txt"], "手工解决后继续只暂存冲突路径");
    assert.equal(await readFile(join(repo.root, "hello.txt"), "utf8"), "manually-merged\n");
    const changes2 = await gitChanges(testRun, repo.root);
    assert.deepEqual(
      changes2.entries.map((entry) => [entry.path, entry.staged]),
      [["feature.txt", false]],
      "无关 WIP 不被手工解决后的继续吞入",
    );
  });
});

test("rebase 继续不会用 add -u 把无关 WIP 吞入重放提交", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    await git(repo.root, "checkout", "-b", "rb-wip-target", repo.hashes.c1!);
    await writeFile(join(repo.root, "hello.txt"), "target\n", "utf8");
    await writeFile(join(repo.root, "unrelated.txt"), "base-unrelated\n", "utf8");
    await git(repo.root, "add", "hello.txt", "unrelated.txt");
    await git(repo.root, "commit", "-m", "目标修改");

    await git(repo.root, "checkout", "-b", "rb-wip-mine", repo.hashes.c1!);
    await writeFile(join(repo.root, "hello.txt"), "mine\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "我的修改");

    const rb = await gitRebase(testRun, repo.root, "rb-wip-target");
    assert.equal(rb.ok, true, rb.error ?? "");
    assert.equal(rb.conflicts, true);

    const resolved = await gitConflictResolve(testRun, repo.root, "hello.txt", "ours");
    assert.equal(resolved.ok, true, resolved.error ?? "");

    // Introduce unrelated unstaged WIP on a tracked file while rebase is paused.
    await writeFile(join(repo.root, "unrelated.txt"), "unrelated-rebase-wip\n", "utf8");
    const cont = await gitSequenceAction(testRun, repo.root, "rebase", "continue");
    assert.equal(cont.ok, false, "存在未暂存无关 WIP 时 rebase --continue 应拒绝而非静默吞入");
    const changes = await gitChanges(testRun, repo.root);
    const wip = changes.entries.find((entry) => entry.path === "unrelated.txt");
    assert.ok(wip && !wip.staged, "无关 WIP 未被自动暂存");

    await git(repo.root, "checkout", "--", "unrelated.txt");
    await gitSequenceAction(testRun, repo.root, "rebase", "abort");
  });
});

test("gitReset 三种模式", async () => {
  await withFixtureRepo(async (repo) => {
    const soft = await gitReset(testRun, repo.root, repo.hashes.c2!, "soft");
    assert.equal(soft.ok, true, soft.error ?? "");
    let status = await git(repo.root, "status", "--porcelain");
    assert.match(status, /^[AM]/, "soft 后改动仍在暂存区");

    const mixed = await gitReset(testRun, repo.root, repo.hashes.c2!, "mixed");
    assert.equal(mixed.ok, true);
    status = await git(repo.root, "status", "--porcelain");
    assert.match(status, /^ M| M/, "mixed 后改动回到工作区");

    const hard = await gitReset(testRun, repo.root, repo.hashes.c2!, "hard");
    assert.equal(hard.ok, true);
    const changes = await gitChanges(testRun, repo.root);
    assert.ok(changes.entries.length >= 1, "hard 后至少剩未跟踪文件");
    assert.ok(
      changes.entries.every((entry) => entry.untracked),
      "hard 后没有已跟踪改动，只剩未跟踪文件",
    );
  });
});

test("gitRevert 生成反向提交", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    // c6 是纯 rename，revert 它不与后续改动冲突。
    const result = await gitRevert(testRun, repo.root, repo.hashes.c6!);
    assert.equal(result.ok, true, result.error ?? "");
    const subject = await git(repo.root, "log", "-1", "--format=%s");
    assert.match(subject, /Revert/);
    const changes = await gitChanges(testRun, repo.root);
    assert.deepEqual(changes.entries, [], "revert 直接生成提交，工作区保持干净");
    const show = await git(repo.root, "show", "--name-status", "--format=", "HEAD");
    assert.match(show, /src\/main\.ts/, "revert 提交恢复了 src/main.ts");
  });
});

test("gitRevert 冲突进入还原序列并支持解决继续与中止", async () => {
  await withFixtureRepo(async (repo) => {
    await cleanTree(repo.root);
    await writeFile(join(repo.root, "hello.txt"), "rev-1\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "提交 1");
    const rev1 = (await git(repo.root, "rev-parse", "HEAD")).trim();

    await writeFile(join(repo.root, "hello.txt"), "rev-2\n", "utf8");
    await git(repo.root, "add", "hello.txt");
    await git(repo.root, "commit", "-m", "提交 2");
    const before = (await git(repo.root, "rev-parse", "HEAD")).trim();

    const conflict = await gitRevert(testRun, repo.root, rev1);
    assert.equal(conflict.ok, true, conflict.error ?? "");
    assert.equal(conflict.conflicts, true);

    const state = await gitSequenceState(testRun, repo.root);
    assert.equal(state.ok, true);
    assert.equal(state.kind, "revert");
    assert.deepEqual(state.conflicts, ["hello.txt"]);

    // Abort restores HEAD and clears the sequence.
    const aborted = await gitSequenceAction(testRun, repo.root, "revert", "abort");
    assert.equal(aborted.ok, true, aborted.error ?? "");
    assert.equal((await git(repo.root, "rev-parse", "HEAD")).trim(), before);
    assert.equal((await gitSequenceState(testRun, repo.root)).kind, "none");

    // Re-trigger conflict, resolve taking theirs (reverted version), and continue.
    const conflict2 = await gitRevert(testRun, repo.root, rev1);
    assert.equal(conflict2.ok, true, conflict2.error ?? "");
    assert.equal(conflict2.conflicts, true);
    const resolved = await gitConflictResolve(testRun, repo.root, "hello.txt", "theirs");
    assert.equal(resolved.ok, true, resolved.error ?? "");
    assert.equal(await readFile(join(repo.root, "hello.txt"), "utf8"), "line1\nline2\n");

    const cont = await gitSequenceAction(testRun, repo.root, "revert", "continue");
    assert.equal(cont.ok, true, cont.error ?? "");
    assert.equal((await gitSequenceState(testRun, repo.root)).kind, "none");
    const subject = await git(repo.root, "log", "-1", "--format=%s");
    assert.match(subject, /Revert/);
  });
});

test("gitRollbackFile 还原已跟踪文件、删除新文件", async () => {
  await withFixtureRepo(async (repo) => {
    const tracked = await gitRollbackFile(testRun, repo.root, "hello.txt");
    assert.equal(tracked.ok, true, tracked.error ?? "");
    const changes = await gitChanges(testRun, repo.root);
    assert.deepEqual(
      changes.entries.map((entry) => entry.path),
      ["untracked.log"],
    );

    const fresh = await gitRollbackFile(testRun, repo.root, "untracked.log");
    assert.equal(fresh.ok, true, fresh.error ?? "");
    const after = await gitChanges(testRun, repo.root);
    assert.deepEqual(after.entries, []);

    // 已暂存的新增文件回滚后同样会取消暂存并从磁盘删除
    await writeFile(join(repo.root, "staged-new.txt"), "new\n", "utf8");
    await git(repo.root, "add", "staged-new.txt");
    const stagedAdd = await gitRollbackFile(testRun, repo.root, "staged-new.txt");
    assert.equal(stagedAdd.ok, true, stagedAdd.error ?? "");
    assert.match(stagedAdd.message ?? "", /已删除/);
    const afterStaged = await gitChanges(testRun, repo.root);
    assert.deepEqual(afterStaged.entries, []);
  });
});

test("formatRollbackPrompt 区分已跟踪、未跟踪与已暂存新增（含 AM 双行）", () => {
  const entries = parseChangesBody("A  added.txt\0AM added-and-edited.txt\0M  tracked.txt\0?? untracked.txt\0");
  const stagedA = entries.find((entry) => entry.path === "added.txt")!;
  const amStaged = entries.find((entry) => entry.path === "added-and-edited.txt" && entry.staged)!;
  const amUnstaged = entries.find((entry) => entry.path === "added-and-edited.txt" && !entry.staged)!;
  const tracked = entries.find((entry) => entry.path === "tracked.txt")!;
  const untracked = entries.find((entry) => entry.path === "untracked.txt")!;

  for (const target of [stagedA, amStaged, amUnstaged]) {
    const prompt = formatRollbackPrompt(target, entries);
    assert.equal(prompt.deletesFile, true);
    assert.equal(prompt.title, "删除新增文件");
    assert.equal(prompt.confirmLabel, "删除");
    assert.match(prompt.message, /永久移除/);
  }
  const trackedPrompt = formatRollbackPrompt(tracked, entries);
  assert.equal(trackedPrompt.deletesFile, false);
  assert.equal(trackedPrompt.title, "回滚改动");
  assert.equal(trackedPrompt.confirmLabel, "回滚");

  const untrackedPrompt = formatRollbackPrompt(untracked, entries);
  assert.equal(untrackedPrompt.deletesFile, true);
  assert.equal(untrackedPrompt.title, "删除文件");
  assert.equal(untrackedPrompt.confirmLabel, "删除");
});

test("gitBranchRename 重命名分支", async () => {
  await withFixtureRepo(async (repo) => {
    const result = await gitBranchRename(testRun, repo.root, "side", "side-renamed");
    assert.equal(result.ok, true, result.error ?? "");
    const branches = await gitBranches(testRun, repo.root);
    assert.ok(branches.locals.some((branch) => branch.shortName === "side-renamed"));
    assert.ok(!branches.locals.some((branch) => branch.shortName === "side"));
  });
});
