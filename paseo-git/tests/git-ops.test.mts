import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { test } from "node:test";
import {
  formatPullSummary,
  describeError,
  fullStderr,
  gitBranchCreate,
  gitBranchDelete,
  gitBranches,
  gitCommit,
  gitLog,
  gitPaths,
  gitPull,
  gitPush,
  gitSequenceState,
  gitStatus,
  gitCheckout,
  gitTagCreate,
  gitTagDelete,
  gitTagDeleteMany,
  gitTags,
  gitWorktreeAdd,
  gitWorktreePrune,
  gitWorktreeRemove,
  gitWorktrees,
  listChildPaths,
  parseForEachRef,
  parseLogBody,
  parseNameStatusTokens,
  parseNumstatTokens,
  parseShortStat,
  parseStatusBody,
  parseTagsBody,
  parseWorktreeList,
  resolveWorktreePath,
  verdictLines,
} from "../server/git-ops.ts";
import type { GitRun } from "../server/git-ops.ts";
import { createBinaryCommit, createTags, git, testRun, withFixtureRepo } from "./fixture.mts";

test("gitStatus 解析分支、领先落后与工作区状态", async () => {
  await withFixtureRepo(async (repo) => {
    const status = await gitStatus(testRun, repo.root);
    assert.equal(status.ok, true);
    assert.equal(status.currentBranch, "main");
    assert.equal(status.detached, false);
    assert.equal(status.upstream, "origin/main");
    assert.equal(status.ahead, 3, "main 领先 origin/main 三个提交（merge、rename、以及 c2 之后）");
    assert.equal(status.behind, 0);
    assert.equal(status.staged, 1, "hello.txt 已暂存修改");
    assert.equal(status.unstaged, 1, "hello.txt 又有未暂存修改");
    assert.equal(status.untracked, 1, "untracked.log");
    assert.equal(status.head, repo.hashes.c6);
    assert.ok(status.root && status.root.length > 0);
  });
});

test("gitStatus 落后上游时 behind 为正数", async () => {
  await withFixtureRepo(async (repo) => {
    await git(repo.root, "reset", "--hard", repo.hashes.c1);
    const status = await gitStatus(testRun, repo.root);
    assert.equal(status.ok, true);
    assert.equal(status.ahead, 0);
    assert.equal(status.behind, 1, "git 输出 “# branch.ab +0 -1”，计数不应带符号");
  });
});

test("gitStatus 在非 git 目录返回友好错误", async () => {
  const status = await gitStatus(async () => {
    throw Object.assign(new Error("fatal: not a git repository (or any of the parent directories): .git"), {
      stderr: "fatal: not a git repository (or any of the parent directories): .git",
    });
  }, "/tmp");
  assert.equal(status.ok, false);
  assert.match(status.error ?? "", /not a git repository/);
});

test("gitBranches 列出本地/远程分支并报告与上游的领先落后", async () => {
  await withFixtureRepo(async (repo) => {
    const branches = await gitBranches(testRun, repo.root);
    assert.equal(branches.ok, true);

    const main = branches.locals.find((branch) => branch.shortName === "main");
    const feature = branches.locals.find((branch) => branch.shortName === "feature");
    const side = branches.locals.find((branch) => branch.shortName === "side");
    assert.ok(main && feature && side, "三个本地分支都在");

    assert.equal(main?.isCurrent, true);
    assert.equal(main?.upstream, "origin/main");
    assert.equal(main?.ahead, 3, "main 领先 origin/main 三个提交（c3、merge、rename）");
    assert.equal(main?.behind, 0);

    // 无上游的分支 ahead/behind 均为 null。
    assert.equal(feature?.upstream, null);
    assert.equal(feature?.ahead, null);
    assert.equal(feature?.behind, null);
    assert.equal(side?.ahead, null);
    assert.equal(side?.behind, null);

    const originMain = branches.remotes.find((branch) => branch.shortName === "origin/main");
    assert.ok(originMain, "远程分支 origin/main 在列表中");
    assert.equal(originMain?.hash, repo.hashes.c2);
  });
});

test("gitLog 返回带父提交/引用/正文的提交（--all）", async () => {
  await withFixtureRepo(async (repo) => {
    const result = await gitLog(testRun, repo.root, "ALL", 100, 0);
    assert.equal(result.ok, true);
    assert.equal(result.commits.length, 6);
    assert.equal(result.hasMore, false);

    const head = result.commits.find((commit) => commit.hash === repo.hashes.c6);
    assert.ok(head);
    assert.equal(head?.subject, "重命名 src/main.ts");
    assert.equal(head?.parents.length, 1);
    // 夹具的作者与提交者是两个人：两对身份都要原样带出来
    assert.equal(head?.authorName, "张三");
    assert.equal(head?.authorEmail, "zhang@example.com");
    assert.equal(head?.committerName, "李四");
    assert.equal(head?.committerEmail, "li@example.com");

    const merge = result.commits.find((commit) => commit.hash === repo.hashes.c4);
    assert.ok(merge);
    assert.equal(merge?.parents.length, 2, "merge 提交有两个父提交");
    assert.deepEqual(
      merge?.parents,
      [repo.hashes.c2, repo.hashes.c3],
      "first-parent 是 main 上的 c2",
    );

    const root = result.commits.find((commit) => commit.hash === repo.hashes.c1);
    assert.ok(root);
    assert.equal(root?.parents.length, 0);
    assert.equal(root?.body, "第一行的说明\n第二行");
    assert.ok(root?.refs.some((ref) => ref === "tag: v1"), "v1 标签出现在引用装饰里");

    const current = result.commits.find((commit) => commit.refs.some((ref) => ref.startsWith("HEAD ->")));
    assert.ok(current, "当前分支带 HEAD -> 装饰");
  });
});

test("gitLog 分支作用域与分页", async () => {
  await withFixtureRepo(async (repo) => {
    const sideOnly = await gitLog(testRun, repo.root, "side", 100, 0);
    assert.equal(sideOnly.ok, true);
    assert.equal(sideOnly.commits.length, 5, "side 包含 merge 及之前的历史，不含 c6");
    assert.ok(sideOnly.commits.some((commit) => commit.hash === repo.hashes.c5));
    assert.ok(sideOnly.commits.some((commit) => commit.hash === repo.hashes.c4));
    assert.ok(!sideOnly.commits.some((commit) => commit.hash === repo.hashes.c6));

    const paged = await gitLog(testRun, repo.root, "ALL", 2, 0);
    assert.equal(paged.commits.length, 2);
    assert.equal(paged.hasMore, true);
    const next = await gitLog(testRun, repo.root, "ALL", 2, 2);
    assert.notEqual(next.commits[0]?.hash, paged.commits[0]?.hash);
  });
});

test("gitLog 按文件路径过滤", async () => {
  await withFixtureRepo(async (repo) => {
    const result = await gitLog(testRun, repo.root, "ALL", 100, 0, "feature.txt");
    assert.equal(result.ok, true);
    // git 默认历史简化：merge 提交被剪枝，只留真正改动该文件的提交
    assert.equal(result.commits.length, 1, "只有引入 feature.txt 的提交");
    assert.equal(result.commits[0]?.hash, repo.hashes.c3);

    const none = await gitLog(testRun, repo.root, "ALL", 100, 0, "does-not-exist.txt");
    assert.equal(none.ok, true);
    assert.equal(none.commits.length, 0);

    const blank = await gitLog(testRun, repo.root, "ALL", 100, 0, "   ");
    assert.equal(blank.commits.length, 6, "空白路径等于不过滤");
  });
});

test("gitCommit 输出文件增删、重命名与状态", async () => {
  await withFixtureRepo(async (repo) => {
    const rename = await gitCommit(testRun, repo.root, repo.hashes.c6);
    assert.equal(rename.ok, true);
    assert.equal(rename.authorName, "张三");
    assert.equal(rename.authorEmail, "zhang@example.com");
    assert.equal(rename.committerName, "李四");
    assert.equal(rename.committerEmail, "li@example.com");
    assert.equal(rename.files.length, 1);
    const file = rename.files[0];
    assert.equal(file?.status, "R");
    assert.equal(file?.path, "src-renamed.ts");
    assert.equal(file?.oldPath, "src/main.ts");
    assert.equal(file?.additions, 0);
    assert.equal(file?.deletions, 0);

    const initial = await gitCommit(testRun, repo.root, repo.hashes.c1);
    assert.equal(initial.files.length, 1);
    assert.equal(initial.files[0]?.path, "hello.txt");
    assert.equal(initial.files[0]?.status, "A");
    assert.equal(initial.files[0]?.additions, 1);

    const merge = await gitCommit(testRun, repo.root, repo.hashes.c4);
    assert.equal(merge.ok, true);
    assert.deepEqual(
      merge.parents,
      [repo.hashes.c2, repo.hashes.c3],
    );
    // --first-parent: merge 相对 c2 的差异就是 feature 带来的文件。
    assert.equal(merge.files.length, 1);
    assert.equal(merge.files[0]?.path, "feature.txt");

    // 二进制文件（先清掉随检出携带的未提交改动）
    await git(repo.root, "checkout", "-q", repo.hashes.c6);
    await git(repo.root, "reset", "--hard", "-q");
    await git(repo.root, "clean", "-fdq");
    const binaryHash = await createBinaryCommit(repo.root);
    const binary = await gitCommit(testRun, repo.root, binaryHash);
    assert.equal(binary.files.length, 1);
    assert.equal(binary.files[0]?.binary, true);
    assert.equal(binary.files[0]?.additions, null);
  });
});

test("gitCheckout 切换分支并报错安全失败", async () => {
  await withFixtureRepo(async (repo) => {
    // hello.txt 的未提交改动与 side 无冲突，git 会带着改动切换成功。
    const carried = await gitCheckout(testRun, repo.root, "side");
    assert.equal(carried.ok, true, "无冲突的改动随检出携带");

    const result = await gitCheckout(testRun, repo.root, "main");
    assert.equal(result.ok, true);

    const missing = await gitCheckout(testRun, repo.root, "does-not-exist");
    assert.equal(missing.ok, false);
    assert.match(missing.error ?? "", /did not match|did not exist/i);
  });
});

test("gitPaths 按层级列出跟踪的目录与文件", async () => {
  await withFixtureRepo(async (repo) => {
    const rootLevel = await gitPaths(testRun, repo.root, "");
    assert.equal(rootLevel.ok, true);
    assert.deepEqual(rootLevel.dirs, ["src"]);
    assert.deepEqual(rootLevel.files, ["feature.txt", "hello.txt", "src-renamed.ts"]);

    const src = await gitPaths(testRun, repo.root, "src/");
    assert.equal(src.ok, true);
    assert.equal(src.dir, "src", "结尾斜杠被归一化");
    assert.deepEqual(src.dirs, ["util"]);
    assert.deepEqual(src.files, []);

    const util = await gitPaths(testRun, repo.root, "src/util");
    assert.deepEqual(util.dirs, []);
    assert.deepEqual(util.files, ["helper.ts"]);

    const bad = await gitPaths(testRun, repo.root, "../escape");
    assert.equal(bad.ok, false);
  });
});

test("gitPaths 中文文件名按 UTF-8 原样返回（不转义成八进制）", async () => {
  await withFixtureRepo(async (repo) => {
    await mkdir(join(repo.root, "文档"), { recursive: true });
    await writeFile(join(repo.root, "文档", "说明.md"), "# 说明\n", "utf8");
    await git(repo.root, "add", "--", "文档/说明.md");
    await git(repo.root, "commit", "-q", "-m", "添加中文文档");

    const rootLevel = await gitPaths(testRun, repo.root, "");
    assert.ok(rootLevel.dirs.includes("文档"), JSON.stringify(rootLevel.dirs));

    const inner = await gitPaths(testRun, repo.root, "文档");
    assert.deepEqual(inner.files, ["说明.md"]);
  });
});

test("listChildPaths 边界", () => {
  const files = ["a.txt", "b/c.txt", "b/d/e.txt", "f/g.txt"];
  const root = listChildPaths(files, "");
  assert.deepEqual(root, { dirs: ["b", "f"], files: ["a.txt"] });
  const b = listChildPaths(files, "b");
  assert.deepEqual(b, { dirs: ["d"], files: ["c.txt"] });
  const none = listChildPaths(files, "missing");
  assert.deepEqual(none, { dirs: [], files: [] });
});

test("parseStatusBody 空输入与 detached", () => {
  const empty = parseStatusBody("");
  assert.equal(empty.currentBranch, null);
  assert.equal(empty.staged, 0);

  const detached = parseStatusBody("# branch.head (detached)\n# branch.oid abc123\n");
  assert.equal(detached.detached, true);
  assert.equal(detached.head, "abc123");
});

test("parseStatusBody 把落后计数解析为非负数", () => {
  // git 以带符号的形式输出："# branch.ab +1 -2"
  const diverged = parseStatusBody("# branch.head main\n# branch.ab +1 -2\n");
  assert.equal(diverged.ahead, 1);
  assert.equal(diverged.behind, 2);

  const behindOnly = parseStatusBody("# branch.head main\n# branch.ab +0 -3\n");
  assert.equal(behindOnly.ahead, 0);
  assert.equal(behindOnly.behind, 3);

  const inSync = parseStatusBody("# branch.head main\n# branch.ab +0 +0\n");
  assert.equal(inSync.behind, 0);
});

test("parseForEachRef 忽略残缺记录", () => {
  const parsed = parseForEachRef("");
  assert.equal(parsed.locals.length, 0);
  const junk = parseForEachRef("garbage-line\n\n");
  assert.equal(junk.locals.length + junk.remotes.length, 0);
});

test("parseLogBody 分隔符安全", () => {
  const commits = parseLogBody("");
  assert.equal(commits.length, 0);
  // 引用列表里的逗号按 ", " 拆分，字段分隔符不受影响
  const one = parseLogBody(
    ["h", "s", "p", "an", "ae", "aI", "cn", "ce", "cI", "HEAD -> main, origin/main", "subject here", "body"].join("\u001f") + "\u001e",
  );
  assert.equal(one.length, 1);
  assert.equal(one[0]?.subject, "subject here");
  assert.deepEqual(one[0]?.refs, ["HEAD -> main", "origin/main"]);
  assert.equal(one[0]?.authorDate, "aI");
  assert.equal(one[0]?.committerName, "cn");
  assert.equal(one[0]?.committerEmail, "ce");
  assert.equal(one[0]?.committerDate, "cI");
});

test("parseNumstatTokens 处理重命名与二进制", () => {
  // -z 格式：普通文件路径内联；重命名是「计数+空路径\0旧\0新」
  const files = parseNumstatTokens(["1\t2\tb.txt", "0\t0\t", "old.txt", "new.txt", "-\t-\tlogo.png"]);
  assert.equal(files.length, 3);
  assert.equal(files[0]?.path, "b.txt");
  assert.equal(files[0]?.oldPath, null);
  assert.equal(files[0]?.additions, 1);
  assert.equal(files[1]?.path, "new.txt");
  assert.equal(files[1]?.oldPath, "old.txt");
  assert.equal(files[2]?.binary, true);
});

test("parseNameStatusTokens 处理重命名顺序", () => {
  const entries = parseNameStatusTokens(["R100", "old.txt", "new.txt", "M", "a.ts"]);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], { path: "new.txt", status: "R", oldPath: "old.txt" });
  assert.deepEqual(entries[1], { path: "a.ts", status: "M", oldPath: null });
});

// ---------------------------------------------------------------------------
// tags
// ---------------------------------------------------------------------------

test("gitTags 列出轻量标签并解析指向的提交", async () => {
  await withFixtureRepo(async (repo) => {
    const result = await gitTags(testRun, repo.root);
    assert.equal(result.ok, true);
    const v1 = result.tags.find((tag) => tag.shortName === "v1");
    assert.ok(v1, "fixture 的 v1 标签在列表中");
    assert.equal(v1?.annotated, false);
    assert.equal(v1?.hash, repo.hashes.c1);
    assert.equal(v1?.commitHash, repo.hashes.c1);
  });
});

test("gitTagCreate 附注/轻量标签与 gitTagDelete", async () => {
  await withFixtureRepo(async (repo) => {
    const annotated = await gitTagCreate(testRun, repo.root, "v2.0", repo.hashes.c2, "发布说明");
    assert.equal(annotated.ok, true, annotated.error ?? "");

    const light = await gitTagCreate(testRun, repo.root, "light", "", "");
    assert.equal(light.ok, true, light.error ?? "");

    const result = await gitTags(testRun, repo.root);
    const v2 = result.tags.find((tag) => tag.shortName === "v2.0");
    assert.ok(v2);
    assert.equal(v2?.annotated, true, "带说明的标签是附注标签");
    assert.equal(v2?.commitHash, repo.hashes.c2, "附注标签剥壳后指向 c2");
    assert.notEqual(v2?.hash, repo.hashes.c2, "附注标签本体是 tag 对象");

    const lightEntry = result.tags.find((tag) => tag.shortName === "light");
    assert.ok(lightEntry);
    assert.equal(lightEntry?.annotated, false);
    assert.equal(lightEntry?.commitHash, repo.hashes.c6, "默认打在 HEAD 上");

    const deleted = await gitTagDelete(testRun, repo.root, "v1");
    assert.equal(deleted.ok, true, deleted.error ?? "");
    const after = await gitTags(testRun, repo.root);
    assert.ok(!after.tags.some((tag) => tag.shortName === "v1"));

    const invalid = await gitTagCreate(testRun, repo.root, "-bad", "", "");
    assert.equal(invalid.ok, false);
    assert.match(invalid.error ?? "", /无效的标签名/);

    const duplicate = await gitTagCreate(testRun, repo.root, "v2.0", "", "");
    assert.equal(duplicate.ok, false, "同名标签被 git 拒绝");
  });
});

test("gitTagDeleteMany 一次删除多个标签", async () => {
  await withFixtureRepo(async (repo) => {
    await gitTagCreate(testRun, repo.root, "v2.0", repo.hashes.c2, "发布说明");
    await gitTagCreate(testRun, repo.root, "light", "", "");
    const result = await gitTagDeleteMany(testRun, repo.root, ["v1", "v2.0", "light"]);
    assert.deepEqual(result, { ok: true, error: null, message: "已删除 3 个标签", remaining: [] });
    assert.deepEqual((await gitTags(testRun, repo.root)).tags, [], "附注、轻量标签一并删除");
  });
});

test("gitTagDeleteMany 只删一个时沿用单删的说法，也不动同名分支", async () => {
  await withFixtureRepo(async (repo) => {
    await git(repo.root, "branch", "v1");
    const result = await gitTagDeleteMany(testRun, repo.root, ["v1"]);
    assert.deepEqual(result, { ok: true, error: null, message: "已删除标签 v1", remaining: [] });
    assert.deepEqual((await gitTags(testRun, repo.root)).tags, []);
    const branches = await gitBranches(testRun, repo.root);
    assert.ok(branches.ok && branches.locals.some((branch) => branch.shortName === "v1"), "同名分支还在");
  });
});

test("gitTagDeleteMany 与分支同名的标签按自己的名字算，混在部分失败的批次里也对", async () => {
  await withFixtureRepo(async (repo) => {
    await git(repo.root, "branch", "v1");
    // 两者并存时 git 把标签的短名消歧成 tags/v1；面板传来的是标签自己的名字 v1
    assert.equal((await gitTags(testRun, repo.root)).tags.find((tag) => tag.name === "refs/tags/v1")?.shortName, "tags/v1");
    const result = await gitTagDeleteMany(testRun, repo.root, ["v1", "gone"]);
    assert.equal(result.ok, true, result.error ?? "");
    assert.deepEqual(result.remaining, ["gone"], "删掉的标签不能因为短名不同被算成没删");
    assert.equal(result.message, "已删除 1 个标签，1 个未删除：gone");
    assert.deepEqual((await gitTags(testRun, repo.root)).tags, []);
    const branches = await gitBranches(testRun, repo.root);
    assert.ok(branches.ok && branches.locals.some((branch) => branch.shortName === "v1"), "同名分支还在");
  });
});

test("gitTagDeleteMany 遇到已不存在的标签：其余照删，并点名没删掉的", async () => {
  await withFixtureRepo(async (repo) => {
    await gitTagCreate(testRun, repo.root, "v2.0", "", "");
    await gitTagCreate(testRun, repo.root, "v3.0", "", "");
    // 面板上次刷新之后，gone 已经在别处被删掉了
    const result = await gitTagDeleteMany(testRun, repo.root, ["v1", "gone", "v2.0"]);
    assert.equal(result.ok, true, "删掉一部分也算执行过：面板要刷新，提示要点名剩下的");
    assert.deepEqual(result.remaining, ["gone"]);
    assert.equal(result.message, "已删除 2 个标签，1 个未删除：gone");

    // 没删掉的太多时，提示只点名前 10 个
    const missing = Array.from({ length: 11 }, (_, index) => `x${index}`);
    const many = await gitTagDeleteMany(testRun, repo.root, ["v3.0", ...missing]);
    assert.deepEqual(
      { remaining: many.remaining, message: many.message },
      { remaining: missing, message: "已删除 1 个标签，11 个未删除：x0、x1、x2、x3、x4、x5、x6、x7、x8、x9 等 11 个" },
    );
    assert.deepEqual((await gitTags(testRun, repo.root)).tags, []);
  });
});

test("gitTagDeleteMany 一个都没删掉时失败，仓库原样", async () => {
  await withFixtureRepo(async (repo) => {
    const result = await gitTagDeleteMany(testRun, repo.root, ["nope", "zzz"]);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /tag 'nope' not found/);
    assert.deepEqual(result.remaining, []);
    assert.equal((await gitTags(testRun, repo.root)).tags.length, 1, "v1 还在");
  });
});

test("gitTagDeleteMany 非法标签名整批拒绝，合法的也不动", async () => {
  await withFixtureRepo(async (repo) => {
    // 与新建、检出一样，标签名只接受字母、数字和 ._/@+-
    await git(repo.root, "tag", "中文版");
    for (const names of [["v1", "-bad"], ["v1", "中文版"]]) {
      const result = await gitTagDeleteMany(testRun, repo.root, names);
      assert.equal(result.ok, false, names.join(","));
      assert.match(result.error ?? "", new RegExp(`无效的标签名：${names[1]}`));
    }
    assert.equal((await gitTags(testRun, repo.root)).tags.length, 2, "两个标签都没被删");

    const empty = await gitTagDeleteMany(testRun, repo.root, []);
    assert.equal(empty.ok, false);
  });
});

test("gitTagDeleteMany 同名只算一次（git 遇到重复名字会放弃整批）", async () => {
  await withFixtureRepo(async (repo) => {
    await gitTagCreate(testRun, repo.root, "v2.0", "", "");
    const result = await gitTagDeleteMany(testRun, repo.root, ["v1", "v2.0", "v1"]);
    assert.equal(result.ok, true, result.error ?? "");
    assert.equal(result.message, "已删除 2 个标签");
    assert.deepEqual(result.remaining, []);
    assert.deepEqual((await gitTags(testRun, repo.root)).tags, []);
  });
});

test("gitTagDeleteMany 标签很多时分批删除，一批出错不影响后面的", async () => {
  await withFixtureRepo(async (repo) => {
    // 405 个标签：两整批（每条命令最多 200 个）再加 5 个
    const names = Array.from({ length: 405 }, (_, index) => `build-${index}`);
    const batches: number[] = [];
    // runChecked 在参数前加了 -c core.quotepath=false
    const counting: GitRun = async (args, cwd, timeoutMs) => {
      if (args[2] === "tag" && args[3] === "-d") batches.push(args.length - 4);
      return testRun(args, cwd, timeoutMs);
    };

    await createTags(repo.root, names, repo.hashes.c6);
    const clean = await gitTagDeleteMany(counting, repo.root, [...names, "v1"]);
    assert.equal(clean.ok, true, clean.error ?? "");
    assert.equal(clean.message, `已删除 ${names.length + 1} 个标签`);
    assert.deepEqual(batches, [200, 200, 6], "每条命令不超过 200 个");
    assert.deepEqual((await gitTags(testRun, repo.root)).tags, []);

    // gone 排在第一批里：第一批报错之后，后面两批照常执行
    batches.length = 0;
    await createTags(repo.root, names, repo.hashes.c6);
    const partial = await gitTagDeleteMany(counting, repo.root, ["gone", ...names]);
    assert.deepEqual(
      { ok: partial.ok, remaining: partial.remaining, message: partial.message, batches: [...batches] },
      {
        ok: true,
        remaining: ["gone"],
        message: `已删除 ${names.length} 个标签，1 个未删除：gone`,
        batches: [200, 200, 6],
      },
    );
    assert.deepEqual((await gitTags(testRun, repo.root)).tags, []);
  });
});

test("gitCheckout 标签进入分离头指针并给出友好提示", async () => {
  await withFixtureRepo(async (repo) => {
    // 清掉 fixture 制造的未提交改动，避免检出被拒
    await git(repo.root, "checkout", "-q", repo.hashes.c6);
    await git(repo.root, "reset", "--hard", "-q");
    await git(repo.root, "clean", "-fdq");

    const result = await gitCheckout(testRun, repo.root, "v1");
    assert.equal(result.ok, true, result.error ?? "");
    assert.match(result.message ?? "", /分离头指针/);
    const status = await gitStatus(testRun, repo.root);
    assert.equal(status.detached, true);

    const back = await gitCheckout(testRun, repo.root, "main");
    assert.equal(back.ok, true);
  });
});

// ---------------------------------------------------------------------------
// branch create / delete
// ---------------------------------------------------------------------------

test("gitBranchCreate 建分支并可选检出", async () => {
  await withFixtureRepo(async (repo) => {
    const created = await gitBranchCreate(testRun, repo.root, "topic", "side", false);
    assert.equal(created.ok, true, created.error ?? "");
    const branches = await gitBranches(testRun, repo.root);
    const topic = branches.locals.find((branch) => branch.shortName === "topic");
    assert.ok(topic);
    assert.equal(topic?.hash, repo.hashes.c5, "从 side 切出");
    assert.equal(topic?.isCurrent, false);

    const checkedOut = await gitBranchCreate(testRun, repo.root, "quick", "HEAD", true);
    assert.equal(checkedOut.ok, true, checkedOut.error ?? "");
    const status = await gitStatus(testRun, repo.root);
    assert.equal(status.currentBranch, "quick");

    const fromHash = await gitBranchCreate(testRun, repo.root, "from-c2", repo.hashes.c2!, false);
    assert.equal(fromHash.ok, true, fromHash.error ?? "");
    const afterHash = await gitBranches(testRun, repo.root);
    assert.equal(
      afterHash.locals.find((branch) => branch.shortName === "from-c2")?.hash,
      repo.hashes.c2,
      "支持从指定提交哈希新建分支",
    );

    const invalid = await gitBranchCreate(testRun, repo.root, "-x", "", false);
    assert.equal(invalid.ok, false);
    assert.match(invalid.error ?? "", /无效的分支名/);

    const duplicate = await gitBranchCreate(testRun, repo.root, "topic", "", false);
    assert.equal(duplicate.ok, false, "重名分支被 git 拒绝");
  });
});

test("gitBranchDelete 安全删除与强制删除", async () => {
  await withFixtureRepo(async (repo) => {
    const safe = await gitBranchDelete(testRun, repo.root, "side", false);
    assert.equal(safe.ok, false, "side 有未合并提交，-d 拒绝");
    assert.match(safe.error ?? "", /not fully merged|未合并/i);

    const forced = await gitBranchDelete(testRun, repo.root, "side", true);
    assert.equal(forced.ok, true, forced.error ?? "");
    const branches = await gitBranches(testRun, repo.root);
    assert.ok(!branches.locals.some((branch) => branch.shortName === "side"));

    const current = await gitBranchDelete(testRun, repo.root, "main", false);
    assert.equal(current.ok, false, "不能删除当前分支");

    const merged = await gitBranchDelete(testRun, repo.root, "feature", false);
    assert.equal(merged.ok, true, "已合并的 feature 可安全删除");
  });
});

// ---------------------------------------------------------------------------
// worktrees
// ---------------------------------------------------------------------------

test("parseWorktreeList 解析 porcelain 块", () => {
  const body = [
    "worktree /repo/main",
    "HEAD aaaa",
    "branch refs/heads/main",
    "",
    "worktree /repo/feature",
    "HEAD bbbb",
    "detached",
    "",
    "worktree /repo/bare.git",
    "bare",
    "",
  ].join("\n");
  const worktrees = parseWorktreeList(body);
  assert.equal(worktrees.length, 3);
  assert.deepEqual(worktrees[0], {
    path: "/repo/main",
    head: "aaaa",
    branch: "refs/heads/main",
    detached: false,
    bare: false,
    isMain: true,
  });
  assert.equal(worktrees[1]?.detached, true);
  assert.equal(worktrees[1]?.branch, null);
  assert.equal(worktrees[1]?.isMain, false);
  assert.equal(worktrees[2]?.bare, true);

  assert.equal(parseWorktreeList("").length, 0);
});

test("resolveWorktreePath 相对目录落在仓库同级并拒绝穿越", () => {
  assert.equal(resolveWorktreePath("/repo/root", "../escape"), null);
  assert.equal(resolveWorktreePath("/repo/root", "a//b"), null);
  assert.equal(resolveWorktreePath("/repo/root", "  "), null);
  assert.equal(resolveWorktreePath("/repo/root", "/abs/path"), "/abs/path");
  assert.equal(resolveWorktreePath("/repo/root", "feature-x"), "/repo/feature-x");
});

test("gitWorktrees 列出 / gitWorktreeAdd 添加 / gitWorktreeRemove 移除", async () => {
  await withFixtureRepo(async (repo) => {
    const parent = await mkdtemp(join(tmpdir(), "paseo-git-wt-"));
    try {
      const initial = await gitWorktrees(testRun, repo.root);
      assert.equal(initial.ok, true);
      assert.equal(initial.worktrees.length, 1);
      assert.equal(initial.worktrees[0]?.isMain, true);
      assert.equal(initial.worktrees[0]?.branch, "refs/heads/main");

      const wtPath = join(parent, "feature-x");
      const added = await gitWorktreeAdd(testRun, repo.root, wtPath, "wt-feature", "");
      assert.equal(added.ok, true, added.error ?? "");

      const listed = await gitWorktrees(testRun, repo.root);
      assert.equal(listed.worktrees.length, 2);
      const realWt = await realpath(wtPath);
      const entry = listed.worktrees.find((worktree) => worktree.path === realWt);
      assert.ok(entry);
      assert.equal(entry?.branch, "refs/heads/wt-feature");
      assert.equal(entry?.detached, false);
      assert.equal(entry?.isMain, false);

      const removed = await gitWorktreeRemove(testRun, repo.root, wtPath, false);
      assert.equal(removed.ok, true, removed.error ?? "");
      const after = await gitWorktrees(testRun, repo.root);
      assert.equal(after.worktrees.length, 1);

      const mainRemove = await gitWorktreeRemove(testRun, repo.root, repo.root, false);
      assert.equal(mainRemove.ok, false, "主 worktree 不能移除");
      assert.match(mainRemove.error ?? "", /主 worktree/);

      const unknown = await gitWorktreeRemove(testRun, repo.root, join(parent, "nope"), false);
      assert.equal(unknown.ok, false);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

test("gitWorktreeAdd 直接检出分支与非法路径", async () => {
  await withFixtureRepo(async (repo) => {
    const parent = await mkdtemp(join(tmpdir(), "paseo-git-wt-"));
    try {
      // 无新分支：直接检出已存在的 side（main 上未占用）
      const wtPath = join(parent, "on-side");
      const added = await gitWorktreeAdd(testRun, repo.root, wtPath, "", "side");
      assert.equal(added.ok, true, added.error ?? "");
      const listed = await gitWorktrees(testRun, repo.root);
      const realWt = await realpath(wtPath);
      const entry = listed.worktrees.find((worktree) => worktree.path === realWt);
      assert.equal(entry?.branch, "refs/heads/side");

      // side 已被占用，再检出会被 git 拒绝（无需真正建目录）
      const conflict = await gitWorktreeAdd(testRun, repo.root, join(parent, "again"), "", "side");
      assert.equal(conflict.ok, false);

      // 相对路径解析到仓库同级目录
      const relative = await gitWorktreeAdd(testRun, repo.root, "sibling-wt", "wt-rel", "");
      assert.equal(relative.ok, true, relative.error ?? "");
      const relativeListed = await gitWorktrees(testRun, repo.root);
      const root = relativeListed.worktrees[0]?.path ?? repo.root;
      assert.ok(
        relativeListed.worktrees.some((worktree) => worktree.path === join(dirname(root), "sibling-wt")),
        "相对目录落在仓库同级",
      );

      const traversal = await gitWorktreeAdd(testRun, repo.root, "../evil", "", "");
      assert.equal(traversal.ok, false);
      assert.match(traversal.error ?? "", /无效的目录名/);
    } finally {
      await rm(parent, { recursive: true, force: true });
      // 清理落在仓库同级的 sibling-wt
      const listed = await gitWorktrees(testRun, repo.root);
      const root = listed.worktrees[0]?.path ?? repo.root;
      await rm(join(dirname(root), "sibling-wt"), { recursive: true, force: true });
    }
  });
});

test("gitWorktreePrune 清理失效记录", async () => {
  await withFixtureRepo(async (repo) => {
    const parent = await mkdtemp(join(tmpdir(), "paseo-git-wt-"));
    try {
      const wtPath = join(parent, "stale");
      const added = await gitWorktreeAdd(testRun, repo.root, wtPath, "wt-stale", "");
      assert.equal(added.ok, true, added.error ?? "");
      // 直接删掉目录模拟外部移除：记录仍挂着，prune 后消失
      await rm(wtPath, { recursive: true, force: true });
      const before = await gitWorktrees(testRun, repo.root);
      assert.equal(before.worktrees.length, 2);

      const pruned = await gitWorktreePrune(testRun, repo.root);
      assert.equal(pruned.ok, true, pruned.error ?? "");
      const after = await gitWorktrees(testRun, repo.root);
      assert.equal(after.worktrees.length, 1);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

test("parseTagsBody 忽略残缺记录", () => {
  assert.equal(parseTagsBody("").length, 0);
  assert.equal(parseTagsBody("garbage\n\n").length, 0);
});

// ---------------------------------------------------------------------------
// fetch / pull
// ---------------------------------------------------------------------------

test("parseShortStat 解析文件数与增删行", () => {
  assert.deepEqual(parseShortStat(""), { files: 0, additions: 0, deletions: 0 });
  assert.deepEqual(parseShortStat(" 3 files changed, 12 insertions(+), 4 deletions(-)"), {
    files: 3,
    additions: 12,
    deletions: 4,
  });
  assert.deepEqual(parseShortStat(" 1 file changed, 5 deletions(-)"), {
    files: 1,
    additions: 0,
    deletions: 5,
  });
  assert.deepEqual(parseShortStat(" 2 files changed"), { files: 2, additions: 0, deletions: 0 });
});

test("formatPullSummary 输出单行摘要", () => {
  const before = "9a4a53ed00000000000000000000000000000000";
  const after = "ffc7185900000000000000000000000000000000";
  assert.equal(
    formatPullSummary(before, after, 2, { files: 2, additions: 2, deletions: 0 }),
    "已快进 2 个提交（9a4a53ed → ffc71859），更新 2 个文件（+2 −0）",
  );
  // 只改二进制时 diff —shortstat 不报增删行
  assert.equal(
    formatPullSummary(before, after, 1, { files: 1, additions: 0, deletions: 0 }),
    "已快进 1 个提交（9a4a53ed → ffc71859），更新 1 个文件",
  );
  assert.equal(
    formatPullSummary(before, after, 3, { files: 0, additions: 0, deletions: 0 }),
    "已快进 3 个提交（9a4a53ed → ffc71859）",
  );
});

test("gitPull 快进后返回简短摘要而不是原始 diffstat", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-"));
  try {
    const origin = join(base, "origin");
    await initRepo(origin);
    await writeFile(join(origin, "a.txt"), "one\n", "utf8");
    const c1 = await commitAll(origin, "c1");

    const clone = join(base, "clone");
    await git(base, "clone", "-q", origin, clone);

    await mkdir(join(origin, "文档"), { recursive: true });
    await writeFile(join(origin, "文档", "说明.md"), "# 说明\n", "utf8");
    await commitAll(origin, "添加中文文档");
    await writeFile(join(origin, "a.txt"), "one\ntwo\n", "utf8");
    const c3 = await commitAll(origin, "修改 a.txt");

    const result = await gitPull(testRun, clone);
    assert.equal(result.ok, true, result.error ?? "");
    const message = result.message ?? "";
    assert.ok(!message.includes("\n"), `摘要只有一行：${message}`);
    assert.match(message, /快进 2 个提交/);
    assert.match(message, /2 个文件（\+2 −0）/);
    assert.ok(message.includes(c1.slice(0, 8)) && message.includes(c3.slice(0, 8)), message);

    const again = await gitPull(testRun, clone);
    assert.equal(again.ok, true, again.error ?? "");
    assert.match(again.message ?? "", /已是最新/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPush 推送领先提交并汇报数量，重复推送提示已是最新", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-push-"));
  try {
    // bare origin: pushing to a checked-out branch of a non-bare repo is refused
    const seed = join(base, "seed");
    await initRepo(seed);
    await writeFile(join(seed, "a.txt"), "one\n", "utf8");
    await commitAll(seed, "c1");
    const origin = join(base, "origin");
    await git(base, "clone", "-q", "--bare", seed, origin);

    const clone = join(base, "clone");
    await git(base, "clone", "-q", origin, clone);

    await writeFile(join(clone, "b.txt"), "new\n", "utf8");
    await commitAll(clone, "本地提交");
    await writeFile(join(clone, "c.txt"), "more\n", "utf8");
    const head = await commitAll(clone, "再提交一个");

    const result = await gitPush(testRun, clone, false);
    assert.equal(result.ok, true, result.error ?? "");
    assert.equal(result.needsUpstream, false);
    assert.match(result.message ?? "", /已推送 2 个提交到 origin\/main/);

    const remotes = await git(clone, "ls-remote", "--heads", "origin");
    assert.ok(remotes.includes(head), "远端收到推送的提交");

    const again = await gitPush(testRun, clone, false);
    assert.equal(again.ok, true, again.error ?? "");
    assert.match(again.message ?? "", /已是最新/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPush 无上游分支时拒绝并提示，setUpstream 后推送到 origin 并建立跟踪", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-push-setup-"));
  try {
    const seed = join(base, "seed");
    await initRepo(seed);
    await writeFile(join(seed, "a.txt"), "one\n", "utf8");
    await commitAll(seed, "c1");
    const origin = join(base, "origin");
    await git(base, "clone", "-q", "--bare", seed, origin);

    const clone = join(base, "clone");
    await git(base, "clone", "-q", origin, clone);

    await git(clone, "checkout", "-q", "-b", "feature/x");
    await writeFile(join(clone, "b.txt"), "feature\n", "utf8");
    await commitAll(clone, "feature 提交");

    const refused = await gitPush(testRun, clone, false);
    assert.equal(refused.ok, false);
    assert.equal(refused.needsUpstream, true);
    assert.match(refused.error ?? "", /feature\/x 没有上游分支/);

    const remotesBefore = await git(clone, "ls-remote", "--heads", "origin");
    assert.ok(!remotesBefore.includes("feature/x"), "确认前不应推送");

    const setup = await gitPush(testRun, clone, true);
    assert.equal(setup.ok, true, setup.error ?? "");
    assert.match(setup.message ?? "", /已推送 feature\/x 并建立上游跟踪 origin\/feature\/x/);

    const remotesAfter = await git(clone, "ls-remote", "--heads", "origin");
    assert.ok(remotesAfter.includes("refs/heads/feature/x"), "远端出现 feature/x");
    const status = await gitStatus(testRun, clone);
    assert.equal(status.upstream, "origin/feature/x", "push -u 建立了跟踪关系");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// push refused by a remote that moved on
// ---------------------------------------------------------------------------

test("gitPush 远端有本地没有的提交时量出分叉，而不是透传 git 原文", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-push-rejected-"));
  try {
    const { clone, otherHead } = await divergedClones(base);
    // 面板按过期的 origin/main 计数：只看到本地领先，看不到远端的新提交
    let status = await gitStatus(testRun, clone);
    assert.equal(status.ahead, 1);
    assert.equal(status.behind, 0);

    const result = await gitPush(testRun, clone, false);
    assert.equal(result.ok, false);
    assert.equal(result.needsUpstream, false);
    assert.deepEqual(result.rejected, { upstream: "origin/main", ahead: 1, behind: 1, pullRebase: false });
    assert.match(result.error ?? "", /远端 origin\/main 有 1 个本地没有的提交，需先整合（变基或合并）后才能推送/);

    // 诊断时已 fetch：面板的领先/落后随即与远端一致
    status = await gitStatus(testRun, clone);
    assert.equal(status.ahead, 1);
    assert.equal(status.behind, 1);

    const remoteHead = (await git(clone, "ls-remote", "origin", "refs/heads/main")).split(/\s+/)[0];
    assert.equal(remoteHead, otherHead, "被拒的推送没有改动远端");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPush 上游已是最新而分叉时同样量出落后", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-push-diverged-"));
  try {
    const { clone } = await divergedClones(base);
    await git(clone, "fetch", "-q"); // 面板已经显示 ↓1，用户仍然点了推送
    const result = await gitPush(testRun, clone, false);
    assert.equal(result.ok, false);
    assert.deepEqual(result.rejected, { upstream: "origin/main", ahead: 1, behind: 1, pullRebase: false });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPush 本地没有待推送的提交时只提示拉取", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-push-behind-"));
  try {
    const { clone } = await divergedClones(base);
    await git(clone, "reset", "-q", "--hard", "HEAD~1"); // 远端有了新提交，本地一个提交也没做
    const result = await gitPush(testRun, clone, false);
    assert.equal(result.ok, false);
    assert.deepEqual(result.rejected, { upstream: "origin/main", ahead: 0, behind: 1, pullRebase: false });
    assert.match(result.error ?? "", /需先拉取后才能推送/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPush 的 rejected.pullRebase 跟随仓库的 pull.rebase 配置", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-push-rebase-pref-"));
  try {
    const { clone } = await divergedClones(base);
    await git(clone, "config", "pull.rebase", "true");
    assert.equal((await gitPush(testRun, clone, false)).rejected?.pullRebase, true);
    await git(clone, "config", "branch.main.rebase", "false"); // 分支上的设置优先
    assert.equal((await gitPush(testRun, clone, false)).rejected?.pullRebase, false);
    await git(clone, "config", "--unset", "pull.rebase");
    await git(clone, "config", "branch.main.rebase", "merges");
    assert.equal((await gitPush(testRun, clone, false)).rejected?.pullRebase, true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPush 其他失败不被当作落后：照旧返回 git 的原文", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-push-unreachable-"));
  try {
    const { clone } = await divergedClones(base);
    await git(clone, "remote", "set-url", "origin", join(base, "nowhere"));
    const result = await gitPush(testRun, clone, false);
    assert.equal(result.ok, false);
    assert.equal(result.rejected, null);
    assert.match(result.error ?? "", /nowhere/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPush 钩子往 stderr 输出淹没了前几行时，仍能从完整输出里认出推送被拒", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-push-hook-noise-"));
  try {
    const { clone } = await divergedClones(base);
    // Git LFS 的上传进度、测试脚本这类 pre-push 钩子往 stderr 写几行，会把 git 的结论
    // 挤出 toast 保留的前 4 行（写到 stdout 的钩子输出不进 stderr，不算）
    await writeFile(
      join(clone, ".git", "hooks", "pre-push"),
      '#!/bin/sh\nfor i in 1 2 3 4 5 6; do echo "hook line $i" >&2; done\nexit 0\n',
      { mode: 0o755 },
    );
    const result = await gitPush(testRun, clone, false);
    assert.equal(result.ok, false);
    assert.deepEqual(result.rejected, { upstream: "origin/main", ahead: 1, behind: 1, pullRebase: false });
    assert.match(result.error ?? "", /远端 origin\/main 有 1 个本地没有的提交/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("fullStderr 给出被包装命令的完整输出，describeError 仍只留 4 行", () => {
  const original = Object.assign(new Error("Command failed"), {
    stderr: "a\nb\nc\nd\ne\n ! [rejected]        main -> main (fetch first)",
  });
  const wrapped = new Error(describeError(original), { cause: original });
  assert.equal(describeError(original), "a\nb\nc\nd");
  assert.equal(fullStderr(wrapped), original.stderr);
  assert.equal(fullStderr(original), null, "没有被包装过的错误没有 cause");
  assert.equal(fullStderr(null), null);
});

// ---------------------------------------------------------------------------
// integrate the remote commits, then push
// ---------------------------------------------------------------------------

test("分叉后变基再推送：历史保持线性，未提交的改动原样保留", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-rebase-"));
  try {
    const { clone, otherHead } = await divergedClones(base);
    await writeFile(join(clone, "local.txt"), "local\nuncommitted\n", "utf8");
    await writeFile(join(clone, "notes.txt"), "untracked\n", "utf8");

    const pulled = await gitPull(testRun, clone, "rebase");
    assert.equal(pulled.ok, true, pulled.error ?? "");
    assert.equal(pulled.conflicts, false);
    assert.match(pulled.message ?? "", /已变基到 origin\/main/);

    assert.equal((await git(clone, "rev-parse", "HEAD~1")).trim(), otherHead, "本地提交接在远端提交之后");
    assert.equal((await git(clone, "rev-list", "--merges", "--count", "HEAD")).trim(), "0", "没有合并提交");
    assert.equal(await readFile(join(clone, "local.txt"), "utf8"), "local\nuncommitted\n", "自动贮藏的改动已恢复");
    assert.equal((await git(clone, "status", "--porcelain")).trimEnd(), " M local.txt\n?? notes.txt");

    const pushed = await gitPush(testRun, clone, false);
    assert.equal(pushed.ok, true, pushed.error ?? "");
    assert.match(pushed.message ?? "", /已推送 1 个提交到 origin\/main/);
    const head = (await git(clone, "rev-parse", "HEAD")).trim();
    assert.equal((await git(clone, "ls-remote", "origin", "refs/heads/main")).split(/\s+/)[0], head);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("分叉后合并再推送：生成一个合并提交", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-merge-"));
  try {
    const { clone } = await divergedClones(base);
    const pulled = await gitPull(testRun, clone, "merge");
    assert.equal(pulled.ok, true, pulled.error ?? "");
    assert.equal(pulled.conflicts, false);
    assert.match(pulled.message ?? "", /已合并 origin\/main/);
    assert.equal((await git(clone, "rev-list", "--merges", "--count", "HEAD")).trim(), "1");

    const pushed = await gitPush(testRun, clone, false);
    assert.equal(pushed.ok, true, pushed.error ?? "");
    assert.match(pushed.message ?? "", /已推送 2 个提交到 origin\/main/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 默认仍只快进：分叉时不合并也不变基，而是报出分叉", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-ff-only-"));
  try {
    const { clone } = await divergedClones(base);
    const pulled = await gitPull(testRun, clone);
    assert.equal(pulled.ok, false);
    assert.equal(pulled.conflicts, false);
    assert.deepEqual(pulled.diverged, { upstream: "origin/main", ahead: 1, behind: 1, pullRebase: false });
    assert.match(
      pulled.error ?? "",
      /本地与 origin\/main 分叉：本地有 1 个提交未推送，远端另有 1 个提交，无法只快进/,
    );
    assert.equal((await git(clone, "rev-list", "--merges", "--count", "HEAD")).trim(), "0", "没有产生合并提交");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 未提交的改动与远端改到同一文件时自动贮藏后快进，改动合并回来", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-parked-"));
  try {
    const { clone } = await overlappingClones(base);
    await writeFile(join(clone, "shared.txt"), "one\ntwo\nthree\nfour\nFIVE\n", "utf8"); // 未提交，第 5 行

    const pulled = await gitPull(testRun, clone);
    assert.equal(pulled.ok, true, pulled.error ?? "");
    assert.equal(pulled.conflicts, false);
    assert.equal(pulled.diverged, null);
    assert.match(pulled.message ?? "", /已快进 1 个提交/);
    assert.match(pulled.message ?? "", /未提交的改动已自动贮藏并恢复/);
    assert.equal(await readFile(join(clone, "shared.txt"), "utf8"), MERGED_ROOMY, "改动合并到了远端版本上");
    assert.equal((await git(clone, "status", "--porcelain")).trimEnd(), " M shared.txt");
    assert.equal((await git(clone, "rev-parse", "HEAD")).trim(), (await git(clone, "rev-parse", "origin/main")).trim());
    assert.equal((await git(clone, "stash", "list")).trim(), "", "贮藏已用完，不留条目");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 自动贮藏恢复后，原先已暂存的改动变为未暂存，新增文件仍暂存", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-parked-staged-"));
  try {
    const { clone } = await overlappingClones(base);
    await writeFile(join(clone, "shared.txt"), "one\ntwo\nthree\nfour\nFIVE\n", "utf8");
    await git(clone, "add", "shared.txt");
    await writeFile(join(clone, "new.txt"), "staged\n", "utf8");
    await git(clone, "add", "new.txt");

    const pulled = await gitPull(testRun, clone);
    assert.equal(pulled.ok, true, pulled.error ?? "");
    // git 的 autostash 恢复时不还原暂存状态（新增文件除外）；OVERVIEW.md 写明了这一点
    assert.equal((await git(clone, "status", "--porcelain")).trimEnd(), "A  new.txt\n M shared.txt");
    assert.equal(await readFile(join(clone, "shared.txt"), "utf8"), MERGED_ROOMY);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 恢复自动贮藏的改动时冲突：分支已快进，报 conflicts 且改动仍在贮藏", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-restash-conflict-"));
  try {
    const { clone } = await divergedClones(base);
    await git(clone, "reset", "-q", "--hard", "HEAD~1");
    await writeFile(join(clone, "shared.txt"), "uncommitted\n", "utf8"); // 与远端提交改的是同一行

    const pulled = await gitPull(testRun, clone);
    assert.equal(pulled.ok, true, pulled.error ?? "");
    assert.equal(pulled.conflicts, true, "git 此时退出码是 0，只能按未合并路径判定");
    assert.equal(pulled.diverged, null);
    assert.match(pulled.message ?? "", /已快进 1 个提交.*但未提交的改动与远端更新冲突：改动已保留在贮藏，请先解决这些冲突/);
    assert.equal((await git(clone, "rev-parse", "HEAD")).trim(), (await git(clone, "rev-parse", "origin/main")).trim());
    assert.equal((await git(clone, "diff", "--name-only", "--diff-filter=U")).trim(), "shared.txt");
    assert.match(await git(clone, "stash", "list"), /autostash/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 未提交的改动不在远端改动的文件里时不贮藏，暂存状态原样保留", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-unstashed-"));
  try {
    const { clone } = await divergedClones(base);
    await git(clone, "reset", "-q", "--hard", "HEAD~1");
    await writeFile(join(clone, "a.txt"), "one\nuncommitted\n", "utf8"); // 远端提交没有动这个文件
    await git(clone, "add", "a.txt");

    const pulled = await gitPull(testRun, clone);
    assert.equal(pulled.ok, true, pulled.error ?? "");
    assert.doesNotMatch(pulled.message ?? "", /自动贮藏/);
    assert.equal((await git(clone, "status", "--porcelain")).trimEnd(), "M  a.txt");
    assert.equal((await git(clone, "stash", "list")).trim(), "");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 旧版 git 不认识 --autostash 时，仍说明是未提交的改动挡住了拉取", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-old-git-"));
  try {
    const { clone } = await divergedClones(base);
    await git(clone, "reset", "-q", "--hard", "HEAD~1");
    const head = (await git(clone, "rev-parse", "HEAD")).trim();
    await writeFile(join(clone, "shared.txt"), "uncommitted\n", "utf8");
    // 2.27 之前没有 --autostash：让 git 像不认识这个选项一样失败
    const oldGit: GitRun = (args, cwd, timeoutMs) =>
      testRun(args.map((arg) => (arg === "--autostash" ? "--no-such-option" : arg)), cwd, timeoutMs);

    const pulled = await gitPull(oldGit, clone);
    assert.equal(pulled.ok, false);
    assert.equal(pulled.diverged, null);
    assert.equal(pulled.error, "未提交的改动会被拉取覆盖，请先提交或贮藏：shared.txt");
    assert.equal((await git(clone, "rev-parse", "HEAD")).trim(), head, "分支没有移动");
    assert.equal(await readFile(join(clone, "shared.txt"), "utf8"), "uncommitted\n", "改动原样保留");
    assert.equal((await git(clone, "status", "--porcelain")).trimEnd(), " M shared.txt");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 远端新增的文件与本地未跟踪的文件同名时点名列出，不被 fetch 输出淹没", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-untracked-"));
  try {
    const { clone, other } = await divergedClones(base);
    await git(clone, "reset", "-q", "--hard", "HEAD~1");
    const head = (await git(clone, "rev-parse", "HEAD")).trim();
    // 远端多出一个新文件和三个新分支：拉取会先把这四样都报一遍
    await writeFile(join(other, "new.txt"), "remote\n", "utf8");
    await commitAll(other, "远端新增文件");
    for (const name of ["feature/x", "feature/y", "release/z"]) {
      await git(other, "branch", name);
      await git(other, "push", "-q", "origin", name);
    }
    await git(other, "push", "-q", "origin", "main");
    await writeFile(join(clone, "new.txt"), "local\n", "utf8");

    const pulled = await gitPull(testRun, clone);
    assert.equal(pulled.ok, false);
    assert.equal(pulled.diverged, null);
    assert.match(pulled.error ?? "", /远端新增的文件与本地未跟踪的文件同名.*new\.txt/);
    assert.doesNotMatch(pulled.error ?? "", /From |\[new branch\]/);
    assert.equal(await readFile(join(clone, "new.txt"), "utf8"), "local\n", "未跟踪文件没有被覆盖");
    assert.equal((await git(clone, "rev-parse", "HEAD")).trim(), head, "分支没有移动");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 同时有会被覆盖的改动和同名未跟踪文件时，点名的是未跟踪文件，改动原样保留", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-untracked-dirty-"));
  try {
    const { clone, other } = await divergedClones(base);
    await git(clone, "reset", "-q", "--hard", "HEAD~1");
    await writeFile(join(other, "new.txt"), "remote\n", "utf8");
    await commitAll(other, "远端新增文件");
    await git(other, "push", "-q", "origin", "main");
    await writeFile(join(clone, "new.txt"), "local\n", "utf8");
    await writeFile(join(clone, "shared.txt"), "base\nuncommitted\n", "utf8");

    const pulled = await gitPull(testRun, clone);
    assert.equal(pulled.ok, false);
    assert.match(pulled.error ?? "", /未跟踪的文件同名.*new\.txt/);
    assert.equal((await git(clone, "status", "--porcelain")).trimEnd(), " M shared.txt\n?? new.txt", "自动贮藏的改动已放回");
    assert.equal((await git(clone, "stash", "list")).trim(), "");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 当前分支没有上游时说明原因，而不是 git 的用法说明", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-no-upstream-"));
  try {
    const { clone } = await divergedClones(base);
    await git(clone, "checkout", "-q", "-b", "no-up");
    const pulled = await gitPull(testRun, clone);
    assert.equal(pulled.ok, false);
    assert.equal(pulled.diverged, null);
    assert.equal(pulled.error, "当前分支 no-up 没有上游分支，无法拉取；推送一次并建立跟踪后即可拉取");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 分离头指针时说明没有可拉取的分支", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-detached-"));
  try {
    const { clone } = await divergedClones(base);
    await git(clone, "checkout", "-q", "--detach");
    const pulled = await gitPull(testRun, clone);
    assert.equal(pulled.ok, false);
    assert.equal(pulled.diverged, null);
    assert.equal(pulled.error, "当前是分离头指针，没有可拉取的分支");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 合并停在冲突时先提示解决冲突，而不是报成分叉", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-unresolved-"));
  try {
    const { clone } = await divergedClones(base);
    await conflictOnSharedFile(clone);
    await git(clone, "fetch", "-q", "origin");
    await git(clone, "merge", "origin/main").catch(() => undefined); // 停在冲突
    assert.equal((await git(clone, "diff", "--name-only", "--diff-filter=U")).trim(), "shared.txt");

    const pulled = await gitPull(testRun, clone);
    assert.equal(pulled.ok, false);
    assert.equal(pulled.diverged, null, "与远端确实分叉，但先得解决眼前的冲突");
    assert.equal(pulled.error, "有未解决的冲突，请先在「改动」中解决，再拉取");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitPull 识别不了的失败保留 git 的判定行，不被前面的 fetch 输出挤掉", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-unreachable-"));
  try {
    const { clone } = await divergedClones(base);
    await git(clone, "remote", "set-url", "origin", join(base, "nowhere"));
    // 让报错前面带上 fetch 的输出（真实拉取里它们在最前面，四个分支更新就占满 toast）
    const chatty: GitRun = async (args, cwd, timeoutMs) => {
      try {
        return await testRun(args, cwd, timeoutMs);
      } catch (err) {
        const fetched = [
          "From origin",
          " * [new branch]      feature/x -> origin/feature/x",
          " * [new branch]      feature/y -> origin/feature/y",
          " = [up to date]      main       -> origin/main",
        ];
        const stderr = `${fetched.join("\n")}\n${(err as { stderr: string }).stderr}`;
        throw Object.assign(new Error("pull failed"), { stderr, cause: err });
      }
    };

    const pulled = await gitPull(chatty, clone);
    assert.equal(pulled.ok, false);
    assert.equal(pulled.diverged, null);
    assert.ok(
      pulled.error?.startsWith(
        `fatal: '${join(base, "nowhere")}' does not appear to be a git repository\nfatal: Could not read from remote repository.`,
      ),
      pulled.error ?? "",
    );
    assert.doesNotMatch(pulled.error ?? "", /From |\[new branch\]/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("verdictLines 从 git 的判定行开始取，跳过前面的 fetch 输出；没有判定行时从头取", () => {
  const refusal = [
    "error: The following untracked working tree files would be overwritten by merge:",
    "\tnew.txt",
    "Please move or remove them before you merge.",
    "Aborting",
  ];
  const stderr = [
    "From /tmp/origin",
    "   a1b2c3d..e4f5a6b  main -> origin/main",
    " * [new branch]      feature/x -> origin/feature/x",
    ...refusal,
    "x",
  ].join("\n");
  assert.equal(verdictLines(stderr), refusal.join("\n"));
  assert.equal(verdictLines("hook: step 1\n\nhook: step 2\nhook: step 3\nhook: step 4\nhook: step 5"), [
    "hook: step 1",
    "hook: step 2",
    "hook: step 3",
    "hook: step 4",
  ].join("\n"));
  assert.equal(verdictLines(""), "");
});

test("变基/合并策略在本地没有未推送提交时就是快进拉取：改动不在同一文件就不贮藏，暂存状态保留", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-integrate-ff-"));
  try {
    for (const strategy of ["rebase", "merge"] as const) {
      const { clone } = await divergedClones(join(base, strategy));
      await git(clone, "reset", "-q", "--hard", "HEAD~1");
      await writeFile(join(clone, "a.txt"), "one\nuncommitted\n", "utf8"); // 远端提交没有动这个文件
      await git(clone, "add", "a.txt");

      const pulled = await gitPull(testRun, clone, strategy);
      assert.equal(pulled.ok, true, `${strategy}：${pulled.error ?? ""}`);
      assert.match(pulled.message ?? "", /已快进 1 个提交/);
      assert.doesNotMatch(pulled.message ?? "", /自动贮藏/);
      assert.equal((await git(clone, "status", "--porcelain")).trimEnd(), "M  a.txt", `${strategy}：仍处于暂存状态`);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("变基/合并策略在本地没有未推送提交时就是快进拉取：同一文件有改动时自动贮藏，恢复冲突同样停下", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-integrate-ff-parked-"));
  try {
    for (const strategy of ["rebase", "merge"] as const) {
      const clean = await overlappingClones(join(base, strategy, "clean"));
      await writeFile(join(clean.clone, "shared.txt"), "one\ntwo\nthree\nfour\nFIVE\n", "utf8");
      const pulled = await gitPull(testRun, clean.clone, strategy);
      assert.equal(pulled.ok, true, `${strategy}：${pulled.error ?? ""}`);
      assert.equal(pulled.conflicts, false);
      assert.match(pulled.message ?? "", /已快进 1 个提交.*未提交的改动已自动贮藏并恢复/);
      assert.equal(await readFile(join(clean.clone, "shared.txt"), "utf8"), MERGED_ROOMY);

      const conflicting = await divergedClones(join(base, strategy, "conflicting"));
      await git(conflicting.clone, "reset", "-q", "--hard", "HEAD~1");
      await writeFile(join(conflicting.clone, "shared.txt"), "uncommitted\n", "utf8"); // 与远端改的是同一行
      const conflicted = await gitPull(testRun, conflicting.clone, strategy);
      assert.equal(conflicted.ok, true, `${strategy}：${conflicted.error ?? ""}`);
      assert.equal(conflicted.conflicts, true, `${strategy}：恢复冲突时停下`);
      assert.match(conflicted.message ?? "", /已快进 1 个提交.*但未提交的改动与远端更新冲突：改动已保留在贮藏/);
      assert.equal((await git(conflicting.clone, "diff", "--name-only", "--diff-filter=U")).trim(), "shared.txt");
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("变基遇到冲突时停在冲突状态交还面板，收起的未提交改动在继续或中止后恢复", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-rebase-conflict-"));
  try {
    const { clone } = await divergedClones(base);
    await conflictOnSharedFile(clone);
    await writeFile(join(clone, "a.txt"), "uncommitted\n", "utf8");

    const pulled = await gitPull(testRun, clone, "rebase");
    assert.equal(pulled.ok, true, pulled.error ?? "");
    assert.equal(pulled.conflicts, true);
    assert.match(
      pulled.message ?? "",
      /变基到 origin\/main 遇到冲突，请解决后继续；未提交的改动已自动收起，继续或中止后恢复/,
    );

    const state = await gitSequenceState(testRun, clone);
    assert.equal(state.ok, true);
    assert.equal(state.kind, "rebase");
    assert.deepEqual(state.conflicts, ["shared.txt"]);
    // 收起的改动既不在工作区，也不在贮藏列表里
    assert.equal(await readFile(join(clone, "a.txt"), "utf8"), "one\n");
    assert.equal((await git(clone, "stash", "list")).trim(), "");

    await git(clone, "rebase", "--abort");
    assert.equal(await readFile(join(clone, "a.txt"), "utf8"), "uncommitted\n");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("合并遇到冲突时同样停在冲突状态，继续后收起的改动随之恢复", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-merge-conflict-"));
  try {
    const { clone } = await divergedClones(base);
    await conflictOnSharedFile(clone);
    await writeFile(join(clone, "a.txt"), "uncommitted\n", "utf8");

    const pulled = await gitPull(testRun, clone, "merge");
    assert.equal(pulled.ok, true, pulled.error ?? "");
    assert.equal(pulled.conflicts, true);
    assert.match(pulled.message ?? "", /合并 origin\/main 遇到冲突，请解决后继续；未提交的改动已自动收起/);
    assert.equal((await gitSequenceState(testRun, clone)).kind, "merge");

    await writeFile(join(clone, "shared.txt"), "resolved\n", "utf8");
    await git(clone, "add", "shared.txt");
    await git(clone, "merge", "--continue");
    assert.equal(await readFile(join(clone, "a.txt"), "utf8"), "uncommitted\n");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("远端新增了与本地未跟踪文件同名的文件时整合被 git 拒绝，未提交的改动原样保留", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-untracked-"));
  try {
    const { clone, other } = await divergedClones(base);
    await writeFile(join(other, "notes.txt"), "from remote\n", "utf8");
    await commitAll(other, "远端新增 notes.txt");
    await git(other, "push", "-q", "origin", "main");
    await writeFile(join(clone, "notes.txt"), "mine, untracked\n", "utf8");
    await writeFile(join(clone, "local.txt"), "local\nuncommitted\n", "utf8");

    for (const strategy of ["rebase", "merge"] as const) {
      const pulled = await gitPull(testRun, clone, strategy);
      assert.equal(pulled.ok, false, strategy);
      assert.equal(pulled.conflicts, false);
      assert.match(pulled.error ?? "", /notes\.txt/, "git 点名了挡路的文件");
      assert.equal((await git(clone, "status", "--porcelain")).trimEnd(), " M local.txt\n?? notes.txt", "改动原样保留");
      assert.equal((await gitSequenceState(testRun, clone)).kind, "none");
      assert.equal(await readFile(join(clone, "notes.txt"), "utf8"), "mine, untracked\n");
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("变基本身成功、但收起的改动与远端冲突时不算完成（git 此时仍返回 0）", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-pull-autostash-conflict-"));
  try {
    const { clone } = await divergedClones(base);
    await writeFile(join(clone, "shared.txt"), "uncommitted\n", "utf8"); // 与远端提交改同一行

    const pulled = await gitPull(testRun, clone, "rebase");
    assert.equal(pulled.ok, true, pulled.error ?? "");
    assert.equal(pulled.conflicts, true, "恢复贮藏时的冲突不能被当成成功");
    assert.match(
      pulled.message ?? "",
      /已变基到 origin\/main，但未提交的改动与远端更新冲突：改动已保留在贮藏，请先解决这些冲突/,
    );
    assert.match(await git(clone, "status", "--porcelain"), /UU shared\.txt/);
    assert.match(await git(clone, "stash", "list"), /autostash/);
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

/**
 * A bare origin with two clones that have diverged: `other` published a commit
 * (it rewrote line 1 of shared.txt) that `clone` has not fetched, and `clone`
 * committed on top of the old tip. `clone` still counts itself as merely ahead.
 */
async function divergedClones(base: string): Promise<{ origin: string; clone: string; other: string; otherHead: string }> {
  const seed = join(base, "seed");
  await initRepo(seed);
  await writeFile(join(seed, "a.txt"), "one\n", "utf8");
  await writeFile(join(seed, "shared.txt"), "base\n", "utf8");
  await commitAll(seed, "c1");
  const origin = join(base, "origin");
  await git(base, "clone", "-q", "--bare", seed, origin);

  const clone = join(base, "clone");
  const other = join(base, "other");
  await git(base, "clone", "-q", origin, clone);
  await git(base, "clone", "-q", origin, other);

  await writeFile(join(other, "shared.txt"), "remote\n", "utf8");
  const otherHead = await commitAll(other, "远端提交");
  await git(other, "push", "-q", "origin", "main");

  await writeFile(join(clone, "local.txt"), "local\n", "utf8");
  await commitAll(clone, "本地提交");
  return { origin, clone, other, otherHead };
}

/** Replace `clone`'s local commit with one that edits the same line as the remote commit. */
async function conflictOnSharedFile(clone: string): Promise<void> {
  await git(clone, "reset", "-q", "--hard", "HEAD~1");
  await writeFile(join(clone, "shared.txt"), "local\n", "utf8");
  await commitAll(clone, "本地改动 shared.txt");
}

const ROOMY = ["one", "two", "three", "four", "five"];

/**
 * A bare origin with two clones like divergedClones, but `clone` has nothing
 * of its own and `other` rewrote only line 1 of a five-line shared.txt. An
 * uncommitted edit lower in the same file still merges with it; git refuses
 * the pull all the same until the edit is parked.
 */
async function overlappingClones(base: string): Promise<{ clone: string; other: string }> {
  const seed = join(base, "seed");
  await initRepo(seed);
  await writeFile(join(seed, "shared.txt"), `${ROOMY.join("\n")}\n`, "utf8");
  await commitAll(seed, "c1");
  const origin = join(base, "origin");
  await git(base, "clone", "-q", "--bare", seed, origin);
  const clone = join(base, "clone");
  const other = join(base, "other");
  await git(base, "clone", "-q", origin, clone);
  await git(base, "clone", "-q", origin, other);
  await writeFile(join(other, "shared.txt"), ["REMOTE", ...ROOMY.slice(1)].join("\n") + "\n", "utf8");
  await commitAll(other, "远端提交");
  await git(other, "push", "-q", "origin", "main");
  return { clone, other };
}

/** shared.txt as it looks once the remote's line 1 and the local line 5 are both in. */
const MERGED_ROOMY = ["REMOTE", "two", "three", "four", "FIVE"].join("\n") + "\n";

test("gitCheckout 与 gitCommit 拒绝会被 git 当作选项的值", async () => {
  await withFixtureRepo(async (repo) => {
    const optionInjection = ["--output=/tmp/evil", "--upload-pack=x", "-uall"];
    for (const bad of optionInjection) {
      const result = await gitCheckout(testRun, repo.root, bad);
      assert.equal(result.ok, false, `${bad} must be rejected`);
      assert.match(result.error ?? "", /无效的检出目标/);
    }
    // 合法目标不受影响：分支与 ref 表达式仍然放行。
    assert.equal((await gitCheckout(testRun, repo.root, "main")).ok, true);
    const detail = await gitCommit(testRun, repo.root, "--help");
    assert.equal(detail.ok, false);
    assert.match(detail.error ?? "", /无效的提交哈希/);
    const headHash = (await testRun(["rev-parse", "HEAD"], repo.root)).trim();
    assert.equal((await gitCommit(testRun, repo.root, headHash)).ok, true);
  });
});
