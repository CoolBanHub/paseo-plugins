import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { test } from "node:test";
import {
  formatPullSummary,
  describeError,
  fullStderr,
  gitBranchCreate,
  gitBranchDelete,
  gitBranchRename,
  gitBranches,
  gitChanges,
  gitCommit,
  gitFetch,
  gitLog,
  gitMerge,
  gitPaths,
  gitPull,
  gitPush,
  gitRebase,
  gitSequenceState,
  gitStatus,
  gitCheckout,
  gitTagCreate,
  gitTagDelete,
  gitTagDeleteMany,
  gitTagList,
  gitTags,
  gitWorktreeAdd,
  gitWorktreePrune,
  gitWorktreeRemove,
  gitWorktrees,
  listChildPaths,
  parseForEachRef,
  parseLeftRightCount,
  parseLogBody,
  parseNameStatusTokens,
  parseNumstatTokens,
  parseShortStat,
  parseStatusBody,
  parseTagsBody,
  parseWorktreeList,
  resolveWorktreePath,
  unreachableRemote,
  verdictLines,
} from "../server/git-ops.ts";
import type { GitRun } from "../server/git-ops.ts";
import {
  gitBranchCreateRpc,
  gitCheckoutRpc,
  gitMergeRpc,
  gitRebaseRpc,
  gitTagCreateRpc,
  gitTagDeleteRpc,
  gitWorktreeAddRpc,
} from "../shared/contracts.ts";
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
    assert.deepEqual(result, { ok: true, error: null, message: "已删除 3 个标签", remaining: [], remote: null });
    assert.deepEqual((await gitTags(testRun, repo.root)).tags, [], "附注、轻量标签一并删除");
  });
});

test("gitTagDeleteMany 只删一个时沿用单删的说法，也不动同名分支", async () => {
  await withFixtureRepo(async (repo) => {
    await git(repo.root, "branch", "v1");
    const result = await gitTagDeleteMany(testRun, repo.root, ["v1"]);
    assert.deepEqual(result, { ok: true, error: null, message: "已删除标签 v1", remaining: [], remote: null });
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
    assert.deepEqual(result, { ok: false, error: "标签不存在：nope、zzz", message: null, remaining: [], remote: null });
    assert.equal((await gitTags(testRun, repo.root)).tags.length, 1, "v1 还在");
  });
});

test("gitTagDeleteMany 以仓库里的标签为准：中文名、横线开头的都照删，别的名字不交给 git", async () => {
  await withFixtureRepo(async (repo) => {
    // 新建时只接受字母、数字和 ._/@+-，但别处打出来的标签什么名字都可能有
    await git(repo.root, "tag", "中文版");
    await git(repo.root, "update-ref", "refs/tags/-x", repo.hashes.c1);
    const seen: string[][] = [];
    const recording: GitRun = async (args, cwd, timeoutMs) => {
      seen.push([...args]);
      return testRun(args, cwd, timeoutMs);
    };
    const result = await gitTagDeleteMany(recording, repo.root, ["中文版", "-x", "v1"]);
    assert.equal(result.ok, true, result.error ?? "");
    assert.deepEqual({ message: result.message, remaining: result.remaining }, { message: "已删除 3 个标签", remaining: [] });
    assert.deepEqual((await gitTags(testRun, repo.root)).tags, []);
    // 名字排在 -- 之后：横线开头的名字不会被 git 当成选项
    const deletion = seen.find((args) => args[3] === "-d");
    assert.deepEqual(deletion?.slice(2, 5), ["tag", "-d", "--"]);

    // 不是标签的名字到不了 git：既不会被当成选项，也钻不进别的命名空间
    seen.length = 0;
    const escaped = await gitTagDeleteMany(recording, repo.root, ["../heads/side", "-bad"]);
    assert.deepEqual(escaped, { ok: false, error: "标签不存在：../heads/side、-bad", message: null, remaining: [], remote: null });
    assert.ok(!seen.some((args) => args.includes("-d")), "这两个名字没有交给 git");
    const branches = await gitBranches(testRun, repo.root);
    assert.ok(branches.ok && branches.locals.some((branch) => branch.shortName === "side"), "side 分支没被当成标签删掉");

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
    // runChecked 在参数前加了 -c core.quotepath=false，名字排在 -- 之后
    const counting: GitRun = async (args, cwd, timeoutMs) => {
      if (args[2] === "tag" && args[3] === "-d") batches.push(args.length - 5);
      return testRun(args, cwd, timeoutMs);
    };

    await createTags(repo.root, names, repo.hashes.c6);
    const clean = await gitTagDeleteMany(counting, repo.root, [...names, "v1"]);
    assert.equal(clean.ok, true, clean.error ?? "");
    assert.equal(clean.message, `已删除 ${names.length + 1} 个标签`);
    assert.deepEqual(batches, [200, 200, 6], "每条命令不超过 200 个");
    assert.deepEqual((await gitTags(testRun, repo.root)).tags, []);

    // 第一批里有一个标签被残留的锁文件挡住：git 放弃这一整批，后面两批照常执行
    batches.length = 0;
    await createTags(repo.root, names, repo.hashes.c6);
    const lock = join(repo.root, ".git", "refs", "tags", "build-0.lock");
    await writeFile(lock, "");
    try {
      const partial = await gitTagDeleteMany(counting, repo.root, names);
      assert.deepEqual(
        { ok: partial.ok, remaining: partial.remaining, message: partial.message, batches: [...batches] },
        {
          ok: true,
          remaining: names.slice(0, 200),
          message: `已删除 ${names.length - 200} 个标签，200 个未删除：${names.slice(0, 10).join("、")} 等 200 个`,
          batches: [200, 200, 5],
        },
      );
      assert.deepEqual(
        (await gitTags(testRun, repo.root)).tags.map((tag) => tag.name).sort(),
        names.slice(0, 200).map((name) => `refs/tags/${name}`).sort(),
        "没删掉的正是第一批",
      );
    } finally {
      await rm(lock);
    }
  });
});

/**
 * A repository with a real remote, the way a clone looks: `clone` tracks
 * `origin/main`, and what it pushes lands in the bare `origin`.
 */
async function cloneOfBareOrigin(base: string): Promise<{ origin: string; clone: string }> {
  const seed = join(base, "seed");
  await initRepo(seed);
  await writeFile(join(seed, "a.txt"), "one\n", "utf8");
  await commitAll(seed, "c1");
  const origin = join(base, "origin");
  await git(base, "clone", "-q", "--bare", seed, origin);
  const clone = join(base, "clone");
  await git(base, "clone", "-q", origin, clone);
  return { origin, clone };
}

/** Tag names a repository has — or a remote, when given its name for `ls-remote` — sorted. */
async function tagNames(dir: string, remote?: string): Promise<string[]> {
  const refs = remote
    ? (await git(dir, "ls-remote", "--refs", "--tags", remote)).split("\n").filter(Boolean).map((line) => line.split("\t")[1] ?? "")
    : (await gitTags(testRun, dir)).tags.map((tag) => tag.name);
  return refs.map((ref) => ref.slice("refs/tags/".length)).sort();
}

test("gitTagDeleteMany 只删本地时 fetch 会把远端上的标签取回来；连远端一起删，fetch 之后也不会回来", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-tag-remote-"));
  try {
    const { clone } = await cloneOfBareOrigin(base);
    await git(clone, "tag", "v1");
    await git(clone, "tag", "-a", "v2.0", "-m", "发布");
    await git(clone, "push", "-q", "origin", "--tags");

    // 面板原先只删本地：远端上还在的标签，下一次 fetch 就回来了
    const local = await gitTagDeleteMany(testRun, clone, ["v1", "v2.0"]);
    assert.deepEqual(local, { ok: true, error: null, message: "已删除 2 个标签", remaining: [], remote: null });
    assert.deepEqual(await tagNames(clone), []);
    await git(clone, "fetch", "-q", "origin", "--prune");
    assert.deepEqual(await tagNames(clone), ["v1", "v2.0"], "远端没删，fetch 把标签取了回来");

    const both = await gitTagDeleteMany(testRun, clone, ["v1", "v2.0"], { remote: true });
    assert.deepEqual(both, {
      ok: true,
      error: null,
      message: "已删除 2 个标签，并删除了 origin 上的 2 个",
      remaining: [],
      remote: { name: "origin", found: 2, deleted: 2, remaining: [], error: null },
    });
    await git(clone, "fetch", "-q", "origin", "--prune");
    assert.deepEqual(await tagNames(clone), [], "fetch 之后没有回来");
    assert.deepEqual(await tagNames(clone, "origin"), [], "远端上也没有了");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitTagDeleteMany 连远端一起删：单个的说法、远端上没有的、只在远端的、中文名和横线开头的", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-tag-remote-cases-"));
  try {
    const { clone } = await cloneOfBareOrigin(base);
    await git(clone, "tag", "v1");
    await git(clone, "push", "-q", "origin", "v1");
    const single = await gitTagDeleteMany(testRun, clone, ["v1"], { remote: true });
    assert.equal(single.message, "已删除标签 v1，并删除了 origin 上的同名标签");
    assert.deepEqual(single.remote, { name: "origin", found: 1, deleted: 1, remaining: [], error: null });

    // 只在本地打的标签：远端上没有，如实说明
    await git(clone, "tag", "local-only");
    const localOnly = await gitTagDeleteMany(testRun, clone, ["local-only"], { remote: true });
    assert.equal(localOnly.message, "已删除标签 local-only，origin 上没有这个标签");
    assert.deepEqual(localOnly.remote, { name: "origin", found: 0, deleted: 0, remaining: [], error: null });

    // 本地已经删掉、远端上还在的：只删远端
    await git(clone, "tag", "stale-1");
    await git(clone, "tag", "stale-2");
    await git(clone, "push", "-q", "origin", "--tags");
    await git(clone, "tag", "-d", "stale-1", "stale-2");
    const remoteOnly = await gitTagDeleteMany(testRun, clone, ["stale-1", "stale-2"], { remote: true });
    assert.deepEqual(
      { ok: remoteOnly.ok, remaining: remoteOnly.remaining, remote: remoteOnly.remote },
      { ok: true, remaining: ["stale-1", "stale-2"], remote: { name: "origin", found: 2, deleted: 2, remaining: [], error: null } },
    );
    assert.equal(remoteOnly.message, "已删除 origin 上的 2 个标签（本地没有这些标签）");
    await git(clone, "fetch", "-q", "origin", "--prune");
    assert.deepEqual(await tagNames(clone), [], "之后 fetch 也不会把它们取回来");

    // 新建时只接受字母、数字和 ._/@+-，但远端上什么名字都可能有
    await git(clone, "update-ref", "refs/tags/中文版", (await git(clone, "rev-parse", "HEAD")).trim());
    await git(clone, "push", "-q", "origin", "refs/tags/中文版");
    const chinese = await gitTagDeleteMany(testRun, clone, ["中文版"], { remote: true });
    assert.deepEqual(
      { ok: chinese.ok, message: chinese.message },
      { ok: true, message: "已删除标签 中文版，并删除了 origin 上的同名标签" },
    );
    assert.deepEqual(await tagNames(clone, "origin"), []);

    // 横线开头的名字在远端上也不能被当成选项：推过去的是引用规格
    const head = (await git(clone, "rev-parse", "HEAD")).trim();
    await git(clone, "update-ref", "refs/tags/-x", head);
    await git(clone, "push", "-q", "origin", "refs/tags/-x");
    const dashed = await gitTagDeleteMany(testRun, clone, ["-x"], { remote: true });
    assert.deepEqual(dashed.remote, { name: "origin", found: 1, deleted: 1, remaining: [], error: null });
    assert.deepEqual(await tagNames(clone, "origin"), []);

    // 本地和远端都没有的
    const nowhere = await gitTagDeleteMany(testRun, clone, ["nope", "zzz"], { remote: true });
    assert.deepEqual(nowhere, { ok: false, error: "标签不存在：nope、zzz；origin 上没有这些标签", message: null, remaining: [], remote: null });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitTagDeleteMany 远端拒绝删除时点名留下的标签和原因，fetch 之后它们会回来", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-tag-remote-refused-"));
  try {
    const { origin, clone } = await cloneOfBareOrigin(base);
    for (const name of ["keep-1", "keep-2", "drop"]) await git(clone, "tag", name);
    await git(clone, "push", "-q", "origin", "--tags");

    // 远端的 update 钩子逐个拒绝：keep-* 是受保护的标签，drop 照删
    const update = join(origin, "hooks", "update");
    await writeFile(update, '#!/bin/sh\ncase "$1" in refs/tags/keep-*) echo "protected tag: $1" >&2; exit 1;; esac\nexit 0\n');
    await chmod(update, 0o755);
    const partial = await gitTagDeleteMany(testRun, clone, ["keep-1", "keep-2", "drop"], { remote: true });
    assert.deepEqual(
      { ok: partial.ok, remaining: partial.remaining, remote: partial.remote },
      { ok: true, remaining: [], remote: { name: "origin", found: 3, deleted: 1, remaining: ["keep-1", "keep-2"], error: "hook declined" } },
    );
    assert.equal(partial.message, "已删除 3 个标签，origin 上还有 2 个没删掉：keep-1、keep-2（hook declined），下次获取远端更新时会被取回来");
    assert.deepEqual(await tagNames(clone), []);
    await git(clone, "fetch", "-q", "origin", "--prune");
    assert.deepEqual(await tagNames(clone), ["keep-1", "keep-2"], "远端留下的标签被 fetch 取回来了");

    // 远端的 pre-receive 钩子拒绝整次推送：一个都删不掉
    await rm(update);
    const preReceive = join(origin, "hooks", "pre-receive");
    await writeFile(
      preReceive,
      '#!/bin/sh\nwhile read old new ref; do\n  if [ "$new" = "0000000000000000000000000000000000000000" ]; then echo "no deletions" >&2; exit 1; fi\ndone\nexit 0\n',
    );
    await chmod(preReceive, 0o755);
    const refused = await gitTagDeleteMany(testRun, clone, ["keep-1", "keep-2"], { remote: true });
    assert.deepEqual(refused.remote, { name: "origin", found: 2, deleted: 0, remaining: ["keep-1", "keep-2"], error: "pre-receive hook declined" });
    assert.equal(
      refused.message,
      "已删除 2 个标签，origin 上还有 2 个没删掉：keep-1、keep-2（pre-receive hook declined），下次获取远端更新时会被取回来",
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitTagDeleteMany 远端访问不了时本地照删，提示远端上的没有删", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-tag-remote-unreachable-"));
  try {
    const { clone } = await cloneOfBareOrigin(base);
    await git(clone, "tag", "v1");
    await git(clone, "push", "-q", "origin", "v1");
    await git(clone, "remote", "set-url", "origin", join(base, "nowhere.git"));
    const result = await gitTagDeleteMany(testRun, clone, ["v1"], { remote: true });
    assert.equal(result.ok, true, result.error ?? "");
    assert.deepEqual(result.remaining, []);
    assert.match(result.remote?.error ?? "", /does not appear to be a git repository/);
    assert.equal((result.remote?.error ?? "").includes("\n"), false, "只带 git 的第一句");
    assert.equal(
      result.message,
      `已删除标签 v1，无法访问 origin（${result.remote?.error}），远端上的标签没有删除，下次获取远端更新时会被取回来`,
    );
    assert.deepEqual(await tagNames(clone), [], "本地照删");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitTagList 带上删除时要清理的远端：上游所在的优先，其次 origin，再次唯一的那个", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-tag-remote-pick-"));
  try {
    const { origin, clone } = await cloneOfBareOrigin(base);
    assert.equal((await gitTagList(testRun, clone)).remote, "origin", "克隆的仓库：上游 origin/main 所在的远端");

    // 多了一个远端：上游还在 origin 上，仍是 origin
    await git(clone, "remote", "add", "team", origin);
    assert.equal((await gitTagList(testRun, clone)).remote, "origin");

    // 上游改到 team 上：跟着上游走，删除时的结果也报这个远端
    await git(clone, "push", "-q", "team", "main");
    await git(clone, "branch", "--set-upstream-to=team/main", "main");
    assert.equal((await gitTagList(testRun, clone)).remote, "team");
    await git(clone, "tag", "v1");
    const onTeam = await gitTagDeleteMany(testRun, clone, ["v1"], { remote: true });
    assert.deepEqual(onTeam.remote, { name: "team", found: 0, deleted: 0, remaining: [], error: null });
    assert.equal(onTeam.message, "已删除标签 v1，team 上没有这个标签");

    // 没有 origin 也没有上游：唯一的远端就是它；有好几个又分不出主次时不猜
    await git(clone, "branch", "--unset-upstream");
    await git(clone, "remote", "remove", "origin");
    assert.equal((await gitTagList(testRun, clone)).remote, "team");
    await git(clone, "remote", "add", "mirror", origin);
    assert.equal((await gitTagList(testRun, clone)).remote, null, "两个远端、没有上游，无法确定删哪一个");
    await git(clone, "tag", "v1");
    const undecided = await gitTagDeleteMany(testRun, clone, ["v1"], { remote: true });
    assert.deepEqual(undecided, { ok: true, error: null, message: "已删除标签 v1", remaining: [], remote: null });

    // 没有远端的仓库
    const alone = join(base, "alone");
    await initRepo(alone);
    await writeFile(join(alone, "a.txt"), "one\n", "utf8");
    await commitAll(alone, "c1");
    await git(alone, "tag", "v1");
    assert.equal((await gitTagList(testRun, alone)).remote, null);
    assert.deepEqual(await gitTagDeleteMany(testRun, alone, ["v1"], { remote: true }), {
      ok: true,
      error: null,
      message: "已删除标签 v1",
      remaining: [],
      remote: null,
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("gitTagDeleteMany 远端也分批删，而且先清远端再删本地", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-tag-remote-batches-"));
  try {
    const { clone } = await cloneOfBareOrigin(base);
    // 405 个标签：两整批（每条命令最多 200 个）再加 5 个
    const names = Array.from({ length: 405 }, (_, index) => `ci-${index}`);
    await createTags(clone, names, (await git(clone, "rev-parse", "HEAD")).trim());
    await git(clone, "push", "-q", "origin", "--tags");

    const pushes: number[] = [];
    const deletes: number[] = [];
    const order: string[] = [];
    const wellFormed: boolean[] = [];
    const recording: GitRun = async (args, cwd, timeoutMs) => {
      // runChecked 在参数前加了 -c core.quotepath=false
      if (args[2] === "push") {
        pushes.push(args.length - 4);
        wellFormed.push(args.slice(4).every((arg) => arg.startsWith(":refs/tags/")));
        order.push("push");
      }
      if (args[2] === "tag" && args[3] === "-d") {
        deletes.push(args.length - 5);
        order.push("tag");
      }
      return testRun(args, cwd, timeoutMs);
    };
    const result = await gitTagDeleteMany(recording, clone, names, { remote: true });
    assert.equal(result.ok, true, result.error ?? "");
    assert.deepEqual(pushes, [200, 200, 5], "每条 push 最多删 200 个");
    assert.deepEqual(deletes, [200, 200, 5], "每条 tag -d 最多删 200 个");
    assert.ok(wellFormed.every(Boolean), "推送的是 :refs/tags/名字 这样的引用规格");
    assert.deepEqual([...new Set(order)], ["push", "tag"], "远端先清干净，本地再删：中途的 fetch 没有东西可取回");
    assert.deepEqual(result.remote, { name: "origin", found: 405, deleted: 405, remaining: [], error: null });
    assert.equal(result.message, "已删除 405 个标签，并删除了 origin 上的 405 个");
    assert.deepEqual(await tagNames(clone), []);
    assert.deepEqual(await tagNames(clone, "origin"), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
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

test("gitCheckout 切到与标签同名的分支上，而不是停在分离头指针", async () => {
  await withFixtureRepo(async (repo) => {
    // 清掉 fixture 制造的未提交改动，避免检出被拒；标签 v1 已有，再建一个同名分支
    await git(repo.root, "checkout", "-q", repo.hashes.c6);
    await git(repo.root, "reset", "--hard", "-q");
    await git(repo.root, "clean", "-fdq");
    await git(repo.root, "branch", "v1", repo.hashes.c5);
    const calls: (readonly string[])[] = [];
    const recording: GitRun = async (args, cwd, timeoutMs) => {
      calls.push(args);
      return testRun(args, cwd, timeoutMs);
    };
    // 直接把 heads/v1 或完整引用交给 git，会停在分离头指针
    await git(repo.root, "checkout", "-q", "heads/v1");
    assert.equal((await gitStatus(testRun, repo.root)).detached, true);

    // 面板列出的短名、分支自己的名字、完整引用，都切到分支上
    for (const [spelling, given] of [
      ["heads/v1", "v1"],
      ["v1", "v1"],
      ["refs/heads/v1", "v1"],
    ] as const) {
      await gitCheckout(testRun, repo.root, "main");
      assert.deepEqual(await gitCheckout(recording, repo.root, spelling), { ok: true, error: null, message: `已切换到 ${spelling}` });
      assert.equal((await gitStatus(testRun, repo.root)).detached, false, spelling);
      assert.equal((await gitBranches(testRun, repo.root)).locals.find((branch) => branch.name === "refs/heads/v1")?.isCurrent, true, spelling);
      assert.deepEqual(calls.filter((args) => args.includes("checkout")), [["-c", "core.quotepath=false", "checkout", given]], spelling);
      calls.length = 0;
    }

    // 同名的标签照旧进分离头指针；普通分支的拼法不变
    await gitCheckout(testRun, repo.root, "main");
    assert.deepEqual(await gitCheckout(testRun, repo.root, "tags/v1"), { ok: true, error: null, message: "已检出 tags/v1（分离头指针）" });
    assert.equal((await gitStatus(testRun, repo.root)).detached, true);
    assert.deepEqual(await gitCheckout(recording, repo.root, "side"), { ok: true, error: null, message: "已切换到 side" });
    assert.ok(calls.some((args) => args.includes("checkout") && args.includes("side")));
  });
});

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

test("gitBranchDelete / gitBranchRename 认得与标签同名的分支和含中文的分支", async () => {
  await withFixtureRepo(async (repo) => {
    // 标签 v1 已有；再建一个同名的分支，git 把分支的短名消歧成 heads/v1
    await git(repo.root, "branch", "v1");
    assert.equal((await gitBranches(testRun, repo.root)).locals.find((branch) => branch.name === "refs/heads/v1")?.shortName, "heads/v1");
    const renamed = await gitBranchRename(testRun, repo.root, "heads/v1", "v1-branch");
    assert.deepEqual(renamed, { ok: true, error: null, message: "已重命名 v1 → v1-branch" });
    await git(repo.root, "branch", "-D", "v1-branch");

    // 面板传 git 的短名（heads/v1）或分支自己的名字（v1）都行；同名的标签不受影响
    for (const spelling of ["heads/v1", "v1"]) {
      await git(repo.root, "branch", "v1");
      assert.deepEqual(await gitBranchDelete(testRun, repo.root, spelling, true), { ok: true, error: null, message: "已删除分支 v1" });
      assert.equal((await gitTags(testRun, repo.root)).tags.length, 1, "标签 v1 还在");
    }

    // 新建时只接受字母、数字和 ._/@+-，但别处建出来的分支什么名字都可能有
    await git(repo.root, "update-ref", "refs/heads/功能/开发", repo.hashes.c1);
    assert.deepEqual(await gitBranchRename(testRun, repo.root, "功能/开发", "dev"), {
      ok: true,
      error: null,
      message: "已重命名 功能/开发 → dev",
    });
    // 新名字是用户输入的，仍按那条规则校验
    assert.deepEqual(await gitBranchRename(testRun, repo.root, "dev", "新版"), { ok: false, error: "无效的分支名", message: null });
    await git(repo.root, "update-ref", "refs/heads/-x", repo.hashes.c1);
    for (const name of ["dev", "-x"]) {
      assert.deepEqual(await gitBranchDelete(testRun, repo.root, name, true), { ok: true, error: null, message: `已删除分支 ${name}` }, name);
    }

    // 不是本地分支的名字：点名说不存在；HEAD 这样的拼法不会被当成某个分支
    assert.deepEqual(await gitBranchDelete(testRun, repo.root, "nope", false), { ok: false, error: "分支 nope 不存在", message: null });
    assert.deepEqual(await gitBranchRename(testRun, repo.root, "nope", "x"), { ok: false, error: "分支 nope 不存在", message: null });
    assert.deepEqual(await gitBranchDelete(testRun, repo.root, "HEAD", true), { ok: false, error: "分支 HEAD 不存在", message: null });
    assert.ok((await gitBranches(testRun, repo.root)).locals.some((branch) => branch.shortName === "main"), "main 还在");
  });
});

test("别处建的引用按 git 列出的名字用：中文名的能筛选历史、检出、合并、变基，也能当起点", async () => {
  await withFixtureRepo(async (repo) => {
    // 清掉 fixture 制造的未提交改动，避免检出被拒
    await git(repo.root, "checkout", "-q", repo.hashes.c6);
    await git(repo.root, "reset", "--hard", "-q");
    await git(repo.root, "clean", "-fdq");
    await git(repo.root, "update-ref", "refs/heads/功能/开发", repo.hashes.c5);
    await git(repo.root, "update-ref", "refs/remotes/origin/远端分支", repo.hashes.c2);
    await git(repo.root, "tag", "中文版", repo.hashes.c1);
    await git(repo.root, "update-ref", "refs/tags/-x", repo.hashes.c1);
    const tag = (await gitTags(testRun, repo.root)).tags.find((entry) => entry.name === "refs/tags/中文版");
    const branch = (await gitBranches(testRun, repo.root)).locals.find((entry) => entry.name === "refs/heads/功能/开发");
    assert.equal(tag?.shortName, "中文版");
    assert.equal(branch?.shortName, "功能/开发");
    const parent = await mkdtemp(join(tmpdir(), "paseo-git-cn-"));
    const calls: (readonly string[])[] = [];
    const recording: GitRun = async (args, cwd, timeoutMs) => {
      calls.push(args);
      return testRun(args, cwd, timeoutMs);
    };

    try {
      // 筛选历史：面板传完整引用，结果与按哈希筛的一样
      for (const [ref, hash] of [
        ["refs/tags/中文版", repo.hashes.c1],
        ["refs/heads/功能/开发", repo.hashes.c5],
      ] as const) {
        const scoped = await gitLog(recording, repo.root, ref, 10, 0);
        assert.equal(scoped.ok, true, `${ref}: ${scoped.error ?? ""}`);
        assert.deepEqual(scoped.commits, (await gitLog(testRun, repo.root, hash, 10, 0)).commits);
      }

      // 检出：标签和远端分支进分离头指针，本地分支切过去
      assert.deepEqual(await gitCheckout(recording, repo.root, tag.shortName), {
        ok: true,
        error: null,
        message: `已检出 ${tag.shortName}（分离头指针）`,
      });
      assert.equal((await gitStatus(testRun, repo.root)).detached, true);
      assert.deepEqual(await gitCheckout(recording, repo.root, branch.shortName), {
        ok: true,
        error: null,
        message: `已切换到 ${branch.shortName}`,
      });
      assert.equal((await gitStatus(testRun, repo.root)).currentBranch, "功能/开发");
      assert.deepEqual(await gitCheckout(recording, repo.root, "origin/远端分支"), {
        ok: true,
        error: null,
        message: "已检出 origin/远端分支（分离头指针）",
      });
      assert.equal((await gitStatus(testRun, repo.root)).detached, true);

      // 合并：main 收下 功能/开发
      await gitCheckout(testRun, repo.root, "main");
      assert.deepEqual(await gitMerge(recording, repo.root, branch.shortName, false), {
        ok: true,
        error: null,
        message: `已合并 ${branch.shortName}`,
        conflicts: false,
      });
      assert.equal((await git(repo.root, "rev-parse", "HEAD^2")).trim(), repo.hashes.c5, "合并提交的第二个父提交就是它");

      // 变基：topic 上的一个提交挪到 功能/开发 上
      await git(repo.root, "checkout", "-q", "-b", "topic", repo.hashes.c2);
      await git(repo.root, "commit", "-q", "--allow-empty", "-m", "topic 提交");
      assert.deepEqual(await gitRebase(recording, repo.root, branch.shortName), {
        ok: true,
        error: null,
        message: `已将当前分支变基到 ${branch.shortName}`,
        conflicts: false,
      });
      assert.equal((await git(repo.root, "rev-parse", "HEAD~1")).trim(), repo.hashes.c5, "topic 的提交挪到了它上面");

      // 当起点：新建分支、打标签、加工作树。面板传完整引用，用户也可能照着面板输入短名
      for (const [spelling, name] of [
        [branch.name, "from-full"],
        [branch.shortName, "from-short"],
      ] as const) {
        assert.deepEqual(await gitBranchCreate(recording, repo.root, name, spelling, false), {
          ok: true,
          error: null,
          message: `已创建分支 ${name}`,
        });
      }
      assert.deepEqual(await gitTagCreate(recording, repo.root, "on-branch", branch.name, ""), {
        ok: true,
        error: null,
        message: "已创建标签 on-branch",
      });
      assert.equal((await git(repo.root, "rev-parse", "on-branch^{commit}")).trim(), repo.hashes.c5);
      // 加工作树：短名把分支带过去，与英文名的分支一样
      const added = await gitWorktreeAdd(recording, repo.root, join(parent, "wt-cn"), "", branch.shortName);
      assert.equal(added.ok, true, added.error ?? "");
      const realWt = await realpath(join(parent, "wt-cn"));
      assert.equal(
        (await gitWorktrees(testRun, repo.root)).worktrees.find((worktree) => worktree.path === realWt)?.branch,
        branch.name,
      );
      // 每个入口都把它原样交给了 git
      const ran = (...parts: string[]) => calls.some((args) => parts.every((part) => args.includes(part)));
      assert.ok(ran("log", tag.name) && ran("log", branch.name));
      assert.ok(ran("checkout", tag.shortName) && ran("checkout", branch.shortName));
      assert.ok(ran("merge", branch.shortName) && ran("rebase", branch.shortName));
      assert.ok(ran("branch", "from-full", branch.name) && ran("branch", "from-short", branch.shortName));
      assert.ok(ran("tag", "on-branch", branch.name) && ran("worktree", branch.shortName));

      // 没列出来的名字、横线开头的短名、git 认得但不是它列出的那种拼法，照旧不交给 git
      calls.length = 0;
      for (const bad of ["功能/没这个", "refs/heads/功能/没这个", "-x", "../heads/side", "--output=/tmp/evil", "remotes/origin/远端分支"]) {
        assert.deepEqual(await gitCheckout(recording, repo.root, bad), { ok: false, error: `无效的检出目标：${bad}`, message: null }, bad);
        assert.deepEqual(await gitMerge(recording, repo.root, bad, false), { ok: false, error: "无效的分支名", message: null, conflicts: false }, bad);
        assert.deepEqual(await gitRebase(recording, repo.root, bad), { ok: false, error: "无效的分支名", message: null, conflicts: false }, bad);
        assert.deepEqual(await gitLog(recording, repo.root, bad, 10, 0), { ok: false, error: "无效的分支名", commits: [], hasMore: false }, bad);
        assert.deepEqual(await gitBranchCreate(recording, repo.root, "ok-name", bad, false), { ok: false, error: "无效的起点", message: null }, bad);
        assert.deepEqual(await gitTagCreate(recording, repo.root, "ok-tag", bad, ""), { ok: false, error: "无效的目标", message: null }, bad);
        assert.deepEqual(await gitWorktreeAdd(recording, repo.root, join(parent, "never"), "", bad), { ok: false, error: "无效的起点", message: null }, bad);
        assert.ok(!calls.some((args) => args.includes(bad)), `${bad} 没有到 git 手里`);
      }
      // 字符规则认的拼法不必对全表，照旧直接给 git
      calls.length = 0;
      assert.deepEqual(await gitCheckout(recording, repo.root, "tags/v1"), { ok: true, error: null, message: "已检出 tags/v1（分离头指针）" });
      assert.deepEqual(calls, [
        ["-c", "core.quotepath=false", "rev-parse", "--show-toplevel"],
        ["-c", "core.quotepath=false", "for-each-ref", "--format=%(refname)%00%(refname:short)", "refs/heads"],
        ["-c", "core.quotepath=false", "checkout", "tags/v1"],
        ["-c", "core.quotepath=false", "symbolic-ref", "-q", "HEAD"],
      ]);

      // 引用表读不出来时按不认识处理，不把名字直接交给 git
      const blinded: GitRun = async (args, cwd, timeoutMs) => {
        if (args.includes("for-each-ref")) throw new Error("fatal: 引用表读不了");
        return testRun(args, cwd, timeoutMs);
      };
      assert.deepEqual(await gitCheckout(blinded, repo.root, branch.shortName), { ok: false, error: `无效的检出目标：${branch.shortName}`, message: null });
      assert.deepEqual(await gitMerge(blinded, repo.root, branch.shortName, false), { ok: false, error: "无效的分支名", message: null, conflicts: false });
      assert.deepEqual(await gitRebase(blinded, repo.root, branch.shortName), { ok: false, error: "无效的分支名", message: null, conflicts: false });
      assert.deepEqual(await gitLog(blinded, repo.root, branch.name, 10, 0), { ok: false, error: "无效的分支名", commits: [], hasMore: false });
      assert.deepEqual(await gitBranchCreate(blinded, repo.root, "ok-name", branch.shortName, false), { ok: false, error: "无效的起点", message: null });
      assert.deepEqual(await gitTagCreate(blinded, repo.root, "ok-tag", branch.shortName, ""), { ok: false, error: "无效的目标", message: null });
      assert.deepEqual(await gitWorktreeAdd(blinded, repo.root, join(parent, "blind"), "", branch.shortName), { ok: false, error: "无效的起点", message: null });

      // 新建的名字是用户输入的，仍只收字母数字和 ._/@+-
      assert.deepEqual(await gitBranchCreate(testRun, repo.root, "新分支", "main", false), { ok: false, error: "无效的分支名", message: null });
      assert.deepEqual(await gitTagCreate(testRun, repo.root, "新标签", "main", ""), { ok: false, error: "无效的标签名", message: null });
      assert.deepEqual(await gitWorktreeAdd(testRun, repo.root, join(parent, "never-branch"), "新分支", "main"), { ok: false, error: "无效的分支名", message: null });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

test("契约放行列出来的引用名和横线开头的拼法，只拦超长和带 NUL 的", () => {
  const repoPath = "/tmp/repo";
  const accepts = (schema: { safeParse(value: unknown): { success: boolean } }, input: unknown) =>
    schema.safeParse(input).success;
  for (const ref of ["tags/中文版", "功能/开发", "origin/远端分支", "v1.0", "abc123", "HEAD"]) {
    assert.equal(accepts(gitCheckoutRpc.input, { repoPath, ref }), true, ref);
    assert.equal(accepts(gitMergeRpc.input, { repoPath, ref }), true, ref);
    assert.equal(accepts(gitRebaseRpc.input, { repoPath, ref }), true, ref);
    assert.equal(accepts(gitBranchCreateRpc.input, { repoPath, name: "topic", startPoint: ref }), true, ref);
    assert.equal(accepts(gitTagCreateRpc.input, { repoPath, name: "v9", ref }), true, ref);
    assert.equal(accepts(gitWorktreeAddRpc.input, { repoPath, path: "wt", ref }), true, ref);
    assert.equal(accepts(gitTagDeleteRpc.input, { repoPath, name: ref }), true, ref);
  }
  for (const bad of ["a".repeat(301), "a\0b"]) {
    assert.equal(accepts(gitCheckoutRpc.input, { repoPath, ref: bad }), false, bad);
    assert.equal(accepts(gitMergeRpc.input, { repoPath, ref: bad }), false, bad);
    assert.equal(accepts(gitRebaseRpc.input, { repoPath, ref: bad }), false, bad);
    assert.equal(accepts(gitBranchCreateRpc.input, { repoPath, name: "topic", startPoint: bad }), false, bad);
    assert.equal(accepts(gitTagCreateRpc.input, { repoPath, name: "v9", ref: bad }), false, bad);
    assert.equal(accepts(gitWorktreeAddRpc.input, { repoPath, path: "wt", ref: bad }), false, bad);
  }
  // 横线开头的拼法契约不拦：处理函数按「不是列出来的名字」拒绝，上一个用例已覆盖
  for (const ref of ["-x", "--output=/tmp/evil"]) {
    assert.equal(accepts(gitCheckoutRpc.input, { repoPath, ref }), true, ref);
    assert.equal(accepts(gitMergeRpc.input, { repoPath, ref }), true, ref);
    assert.equal(accepts(gitBranchCreateRpc.input, { repoPath, name: "topic", startPoint: ref }), true, ref);
  }
  // 新名字仍走那条字符规则；空的起点照旧表示不传
  assert.equal(accepts(gitBranchCreateRpc.input, { repoPath, name: "新分支" }), false);
  assert.equal(accepts(gitTagCreateRpc.input, { repoPath, name: "新标签" }), false);
  assert.equal(accepts(gitWorktreeAddRpc.input, { repoPath, path: "wt", newBranch: "新分支" }), false);
  assert.deepEqual(gitBranchCreateRpc.input.parse({ repoPath, name: "topic" }), { repoPath, name: "topic", startPoint: "HEAD", checkout: false });
  assert.deepEqual(gitWorktreeAddRpc.input.parse({ repoPath, path: "wt" }), { repoPath, path: "wt", newBranch: "", ref: "" });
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
    "worktree /repo/gone",
    "HEAD cccc",
    "branch refs/heads/gone",
    "prunable gitdir file points to non-existent location",
    "",
  ].join("\n");
  const worktrees = parseWorktreeList(body);
  assert.equal(worktrees.length, 4);
  // 只读 porcelain：每个 worktree 在做什么（status / base / latest）由 gitWorktrees 随后补上。
  assert.deepEqual(worktrees[0], {
    path: "/repo/main",
    head: "aaaa",
    branch: "refs/heads/main",
    detached: false,
    bare: false,
    isMain: true,
    prunable: false,
    isCurrent: false,
    status: null,
    base: null,
    latest: null,
  });
  assert.equal(worktrees[1]?.detached, true);
  assert.equal(worktrees[1]?.branch, null);
  assert.equal(worktrees[1]?.isMain, false);
  assert.equal(worktrees[2]?.bare, true);
  assert.equal(worktrees[3]?.prunable, true, "目录没了的 worktree 记着 prunable");

  assert.equal(parseWorktreeList("").length, 0);
});

test("parseLeftRightCount 读出两侧各自的提交数", () => {
  assert.deepEqual(parseLeftRightCount("0\t2\n"), { left: 0, right: 2 });
  assert.deepEqual(parseLeftRightCount(" 3  5 "), { left: 3, right: 5 });
  assert.equal(parseLeftRightCount(""), null);
  assert.equal(parseLeftRightCount("2"), null);
  assert.equal(parseLeftRightCount("fatal: bad revision"), null);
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

test("gitWorktrees 说出每个 worktree 的改动、相对主 worktree 的领先落后和最新提交", async () => {
  await withFixtureRepo(async (repo) => {
    const parent = await mkdtemp(join(tmpdir(), "paseo-git-wt-"));
    try {
      // 新分支建在 side 上：side 有一个 main 没有的提交，main 也有一个 side 没有的（夹具里 c5 与 c6）。
      const onSide = join(parent, "on-side");
      const added = await gitWorktreeAdd(testRun, repo.root, onSide, "wt-side", "side");
      assert.equal(added.ok, true, added.error ?? "");
      const realSide = await realpath(onSide);
      await writeFile(join(realSide, "notes.md"), "还没提交\n", "utf8");
      await writeFile(join(realSide, "hello.txt"), "line1\nline2\n改过\n", "utf8");
      await git(realSide, "add", "hello.txt");

      // 停在 c1 上的分离头指针：main 上 c1 之后的四个提交（c2、c3、c4、c6）它都没有。
      const atC1 = join(parent, "at-c1");
      await git(repo.root, "worktree", "add", "--quiet", "--detach", atC1, repo.hashes.c1);
      const realAtC1 = await realpath(atC1);

      const listed = await gitWorktrees(testRun, repo.root);
      assert.equal(listed.ok, true, listed.error ?? "");
      assert.equal(listed.worktrees.length, 3);
      const byPath = (path: string) => listed.worktrees.find((worktree) => worktree.path === path);
      const main = byPath(await realpath(repo.root));
      const side = byPath(realSide);
      const old = byPath(realAtC1);
      assert.ok(main && side && old);

      // 主 worktree：夹具里的暂存、未暂存、未跟踪各一处；领先 origin/main 三个提交；最新提交是 c6。
      assert.equal(main.isCurrent, true);
      assert.deepEqual(main.status, { staged: 1, unstaged: 1, untracked: 1, upstream: "origin/main", ahead: 3, behind: 0 });
      assert.deepEqual(main.base, { branch: "main", ahead: 0, behind: 0 });
      assert.equal(main.latest?.hash, repo.hashes.c6);
      assert.equal(main.latest?.subject, "重命名 src/main.ts");
      assert.equal(main.latest?.date, "2026-01-05T09:30:00+08:00");
      assert.ok(repo.hashes.c6.startsWith(main.latest?.shortHash ?? ""), "缩写哈希是完整哈希的前缀");

      // wt-side：一个已暂存的修改和一个未跟踪文件；没有上游；领先 main 一个、落后一个；最新提交是 c5。
      assert.equal(side.isCurrent, false);
      assert.equal(side.branch, "refs/heads/wt-side");
      assert.deepEqual(side.status, { staged: 1, unstaged: 0, untracked: 1, upstream: null, ahead: null, behind: null });
      assert.deepEqual(side.base, { branch: "main", ahead: 1, behind: 1 });
      assert.equal(side.latest?.hash, repo.hashes.c5);
      assert.equal(side.latest?.subject, "side 分支提交");

      // 分离头指针：干净的目录，没有提交是 main 没有的，落后四个。
      assert.equal(old.detached, true);
      assert.deepEqual(old.status, { staged: 0, unstaged: 0, untracked: 0, upstream: null, ahead: null, behind: null });
      assert.deepEqual(old.base, { branch: "main", ahead: 0, behind: 4 });
      assert.equal(old.latest?.subject, "初始提交");

      // 面板开在哪个 worktree 里，哪个就是当前的那个。
      const fromSide = await gitWorktrees(testRun, realSide);
      assert.deepEqual(
        fromSide.worktrees.filter((worktree) => worktree.isCurrent).map((worktree) => worktree.path),
        [realSide],
      );

      // 目录被删了：记录还在，改动读不到，提交照样读得出来（按哈希读，不需要目录）。
      await rm(realAtC1, { recursive: true, force: true });
      const gone = (await gitWorktrees(testRun, repo.root)).worktrees.find((worktree) => worktree.path === realAtC1);
      assert.equal(gone?.prunable, true);
      assert.equal(gone?.status, null);
      assert.deepEqual(gone?.base, { branch: "main", ahead: 0, behind: 4 });
      assert.equal(gone?.latest?.subject, "初始提交");

      // 还没有提交的 worktree：没有最新的提交，也没有可比的；目录在，改动照常读。
      const fresh = join(parent, "fresh");
      await git(repo.root, "worktree", "add", "--quiet", "-b", "fresh", fresh);
      const realFresh = await realpath(fresh);
      await git(realFresh, "checkout", "--quiet", "--orphan", "unborn");
      const unborn = (await gitWorktrees(testRun, repo.root)).worktrees.find((worktree) => worktree.path === realFresh);
      assert.equal(unborn?.head, "0".repeat(40));
      assert.equal(unborn?.latest, null);
      assert.equal(unborn?.base, null);
      assert.ok(unborn?.status, "目录在，改动读得出来");
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

test("gitLog 按范围只列出 main 还没有的提交；gitChanges 读的是给它的那个 worktree", async () => {
  await withFixtureRepo(async (repo) => {
    const parent = await mkdtemp(join(tmpdir(), "paseo-git-wt-"));
    try {
      const onSide = join(parent, "on-side");
      const added = await gitWorktreeAdd(testRun, repo.root, onSide, "wt-side", "side");
      assert.equal(added.ok, true, added.error ?? "");
      const realSide = await realpath(onSide);
      await writeFile(join(realSide, "notes.md"), "还没提交\n", "utf8");

      // 详情里的提交列表是「主 worktree 的 HEAD..这个 worktree 的 HEAD」：两边都是哈希，不会被同名的引用带偏。
      const only = await gitLog(testRun, repo.root, `${repo.hashes.c6}..${repo.hashes.c5}`, 50, 0);
      assert.equal(only.ok, true, only.error ?? "");
      assert.deepEqual(
        only.commits.map((commit) => commit.hash),
        [repo.hashes.c5],
      );
      assert.equal(only.hasMore, false);

      // 传哪个 worktree 的路径，读到的就是那个 worktree 的未提交改动。
      const changes = await gitChanges(testRun, realSide);
      assert.deepEqual(changes.ok ? changes.entries.map((entry) => entry.path) : changes.error, ["notes.md"]);
      const inMain = await gitChanges(testRun, repo.root);
      assert.ok(inMain.ok && !inMain.entries.some((entry) => entry.path === "notes.md"));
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

/** git 的原话：origin 经 ~/.ssh/config 里的 ProxyCommand 走本机代理，线路断开时（GitHub，OpenSSH 10.3）。 */
const VIA_PROXY = [
  "Connection closed by UNKNOWN port 65535",
  "fatal: Could not read from remote repository.",
  "",
  "Please make sure you have the correct access rights",
  "and the repository exists.",
].join("\n");
const NETWORK = "；这是网络或代理的问题，不是密钥或权限问题，检查网络或代理后重试";

test("unreachableRemote 把连不上远端的报错换成面板的说明，点出是哪里不通", () => {
  const unreachable = (lines: string[], why: string) =>
    assert.equal(unreachableRemote(lines.join("\n")), `连不上远端仓库：${why}${NETWORK}`, lines.join("\n"));
  // 前四条是 git 2.54 在 macOS 上对着不通的端口和域名跑出来的原话；其余按 curl、OpenSSH 各自固定的写法
  unreachable([VIA_PROXY], "经代理命令转发的 SSH 连接在握手前就断了");
  unreachable(
    ["ssh: connect to host 127.0.0.1 port 1: Connection refused", "fatal: Could not read from remote repository."],
    "连接 127.0.0.1:1 被拒绝",
  );
  unreachable(
    ["fatal: unable to access 'http://127.0.0.1:1/x.git/': Failed to connect to 127.0.0.1 port 1 after 2 ms: Couldn't connect to server"],
    "连接 127.0.0.1:1 失败",
  );
  unreachable(
    ["fatal: unable to access 'http://nonexistent.invalid/x.git/': Could not resolve host: nonexistent.invalid"],
    "解析不了主机名 nonexistent.invalid",
  );
  unreachable(
    ["kex_exchange_identification: Connection closed by remote host", "fatal: Could not read from remote repository."],
    "SSH 连接在握手前就断了",
  );
  unreachable(
    ["Connection closed by 140.82.121.4 port 22", "fatal: Could not read from remote repository."],
    "SSH 连接被 140.82.121.4:22 关闭",
  );
  unreachable(
    ["Connection reset by 140.82.121.4 port 22", "fatal: the remote end hung up unexpectedly"],
    "SSH 连接被 140.82.121.4:22 重置",
  );
  unreachable(
    ["ssh: connect to host github.com port 22: Operation timed out", "fatal: Could not read from remote repository."],
    "连接 github.com:22 超时",
  );
  unreachable(
    [
      "ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known",
      "fatal: Could not read from remote repository.",
    ],
    "解析不了主机名 github.com",
  );
  unreachable(
    ["fatal: unable to access 'https://github.com/x/y.git/': Operation timed out after 300000 milliseconds with 0 bytes received"],
    "连接超时",
  );
  unreachable(
    ["fatal: unable to access 'https://github.com/x/y.git/': Received HTTP code 502 from proxy after CONNECT"],
    "代理拒绝建立连接，HTTP 502",
  );
  // 先读到的是原因：nc 拨不通代理，ssh 随后报连接被关闭
  unreachable(
    [
      "nc: connect to 127.0.0.1 port 7897 (tcp) failed: Connection refused",
      "ssh_exchange_identification: Connection closed by remote host",
      "fatal: Could not read from remote repository.",
    ],
    "代理 127.0.0.1:7897 连不上",
  );
  unreachable(
    [
      "Writing objects: 100% (3/3), 500 bytes | 500.00 KiB/s, done.",
      "error: RPC failed; curl 56 Recv failure: Connection reset by peer",
      "fatal: the remote end hung up unexpectedly",
    ],
    "传输中断",
  );
  unreachable(
    ["fatal: unable to access 'https://github.com/x/y.git/': Error in the HTTP2 framing layer"],
    "连接中断",
  );
  // 拉取先把 fetch 的输出写在前面，原因在后面
  unreachable(
    [
      "From origin",
      " * [new branch]      feature/x -> origin/feature/x",
      "ssh: connect to host github.com port 22: Connection refused",
      "fatal: Could not read from remote repository.",
    ],
    "连接 github.com:22 被拒绝",
  );
  assert.equal(describeError({ stderr: VIA_PROXY }), unreachableRemote(VIA_PROXY), "toast 读的 describeError 也换成这句");
});

test("unreachableRemote：不是连不上的失败留给 git 的原话，权限不够尤其如此", () => {
  const kept = (stderr: string) => assert.equal(unreachableRemote(stderr), null, stderr);
  kept("git@github.com:xmsz-stu/baby-sit.git: Permission denied (publickey).\nfatal: Could not read from remote repository.");
  kept("ERROR: Repository not found.\nfatal: Could not read from remote repository.");
  kept("fatal: '/tmp/nowhere' does not appear to be a git repository\nfatal: Could not read from remote repository.");
  kept("fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 403");
  kept(
    "fatal: unable to access 'https://github.com/x/y.git/': server certificate verification failed. CAfile: /etc/ssl/certs/ca-certificates.crt CRLfile: none",
  );
  kept("fatal: unable to access 'github.comfoo': URL using bad/illegal format or missing URL");
  // 钩子输出里提到的不算：不在行首
  kept("deploy: ssh: connect to host github.com port 22: Connection refused");
  kept("");
});

test("获取、拉取、推送连不上远端时提示是网络或代理的问题；远端上的标签没删成时原因用短的一句", async () => {
  await withFixtureRepo(async (repo) => {
    // 只有联网的命令失败，其余照常跑（runChecked 先给参数带上 -c 全局选项）
    const offline: GitRun = async (args, cwd, timeoutMs) => {
      if (["fetch", "pull", "push", "ls-remote"].includes((args[0] === "-c" ? args[2] : args[0]) ?? "")) {
        throw Object.assign(new Error("exit 128"), { stderr: `${VIA_PROXY}\n` });
      }
      return testRun(args, cwd, timeoutMs);
    };
    assert.equal((await gitFetch(offline, repo.root)).error, unreachableRemote(VIA_PROXY));
    for (const strategy of [undefined, "rebase", "merge"] as const) {
      const pulled = await gitPull(offline, repo.root, strategy);
      assert.equal(pulled.ok, false);
      assert.equal(pulled.diverged, null, "远端不通时不按分叉处理");
      assert.equal(pulled.error, unreachableRemote(VIA_PROXY));
    }
    const pushed = await gitPush(offline, repo.root, false);
    assert.equal(pushed.ok, false);
    assert.equal(pushed.rejected, null);
    assert.equal(pushed.error, unreachableRemote(VIA_PROXY));
    assert.equal((await git(repo.root, "rev-parse", "HEAD")).trim(), repo.hashes.c6, "获取、拉取、推送都没动仓库");
    // 前面已经说了访问不了，括号里只要原因
    const tags = await gitTagDeleteMany(offline, repo.root, ["v1"], { remote: true });
    assert.equal(tags.ok, true);
    assert.equal(
      tags.message,
      "已删除标签 v1，无法访问 origin（经代理命令转发的 SSH 连接在握手前就断了），远端上的标签没有删除，下次获取远端更新时会被取回来",
    );
  });
});

/** execFile 在 timeout 到了时的错误：killed、code null，stderr 里是 git 到那时打印过的东西。 */
const stopped = (stderr: string, command: string) =>
  Object.assign(new Error(`Command failed: git ${command}`), { killed: true, signal: "SIGTERM", code: null, stdout: "", stderr });

/** 一个字都没打印就被停下的推送，在面板嘴里是什么。 */
const TIMED_OUT = "连不上远端仓库：等了 120 秒没有回应，已中止；多半是网络或代理的问题，不是密钥或权限问题，检查网络或代理后重试";
/** 推送的上限长些：它还要等仓库的推送前钩子（PUSH_TIMEOUT_MS，五分钟）。 */
const PUSH_TIMED_OUT = "连不上远端仓库：等了 300 秒没有回应，已中止；多半是网络或代理的问题，不是密钥或权限问题，检查网络或代理后重试";

/** 只有联网的命令失败（runChecked 先给参数带上 -c 全局选项），其余照常跑；失败成什么样由 `failed` 说。 */
const failingRemotes = (failed: (command: string) => never): GitRun =>
  async (args, cwd, timeoutMs) => {
    const command = args[0] === "-c" ? args[2] : args[0];
    if (["fetch", "pull", "push", "ls-remote"].includes(command ?? "")) failed(command ?? "");
    return testRun(args, cwd, timeoutMs);
  };

test("远端收下连接却一直不回应、到超时被停下时报连不上远端；钩子说过话的显示钩子的话，不出本机的命令不怪远端", async () => {
  await withFixtureRepo(async (repo) => {
    const stalled = failingRemotes(() => {
      throw stopped("", "push");
    });
    const pushed = await gitPush(stalled, repo.root, false);
    assert.equal(pushed.ok, false);
    assert.equal(pushed.rejected, null);
    assert.equal(pushed.error, PUSH_TIMED_OUT);
    // 推送前的钩子跑到一半被停下：它说过的话比超时更说明情况
    const hooking = failingRemotes(() => {
      throw stopped("Running tests…\n.. 40 passed\n", "push");
    });
    assert.equal((await gitPush(hooking, repo.root, false)).error, "Running tests…\n.. 40 passed");
    // 不出本机的命令被停下时没有远端可怪，还是 execFile 的那句话
    const local: GitRun = async (args, cwd, timeoutMs) => {
      if (args[2] === "tag") throw stopped("", "tag -d v1");
      return testRun(args, cwd, timeoutMs);
    };
    const tags = await gitTagDeleteMany(local, repo.root, ["v1"]);
    assert.equal(tags.ok, false);
    assert.equal(tags.error, "Command failed: git tag -d v1");
    // 读远端上的标签时等不到回应：前面已经说了访问不了，括号里只要原因
    const listing = failingRemotes(() => {
      throw stopped("", "ls-remote");
    });
    const remote = await gitTagDeleteMany(listing, repo.root, ["v1"], { remote: true });
    assert.equal(
      remote.message,
      "已删除标签 v1，无法访问 origin（等了 30 秒没有回应，已中止），远端上的标签没有删除，下次获取远端更新时会被取回来",
    );
  });
});

test("真的等不到回应：获取、拉取、推送在超时后报连不上远端，本地记着的分叉不拿来解释这次失败", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-git-stalled-"));
  // 收下连接、一个字节也不回：代理节点挂了就是这样
  const sockets = new Set<Socket>();
  const silence = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  try {
    silence.listen(0, "127.0.0.1");
    await once(silence, "listening");
    const { clone } = await divergedClones(base);
    // 上次 fetch 之后两边各有新提交：本地记着的远端既领先又落后
    await git(clone, "fetch", "-q", "origin");
    await git(clone, "remote", "set-url", "origin", `http://127.0.0.1:${(silence.address() as AddressInfo).port}/x.git`);
    // 超时从 120 秒（推送 300 秒）缩到 1 秒，不然这项测试要等上两分钟；提示里说的是插件自己的上限，不随这里缩
    const impatient: GitRun = async (args, cwd, timeoutMs) => testRun(args, cwd, timeoutMs === 120_000 || timeoutMs === 300_000 ? 1000 : timeoutMs);
    const said = TIMED_OUT;
    assert.equal((await gitFetch(impatient, clone)).error, said);
    for (const strategy of [undefined, "rebase", "merge"] as const) {
      const pulled = await gitPull(impatient, clone, strategy);
      assert.equal(pulled.ok, false);
      assert.equal(pulled.diverged, null, "没 fetch 到，本地记着的差距说明不了这次失败");
      assert.equal(pulled.error, said);
    }
    assert.equal((await gitPush(impatient, clone, false)).error, PUSH_TIMED_OUT);
    // git 自己报了连不上的，同样不拿分叉解释
    const offline = failingRemotes(() => {
      throw Object.assign(new Error("exit 128"), { stderr: `${VIA_PROXY}\n` });
    });
    const unreachable = await gitPull(offline, clone);
    assert.equal(unreachable.diverged, null);
    assert.equal(unreachable.error, unreachableRemote(VIA_PROXY));
  } finally {
    // 被停下的 git 留下的 remote-https 子进程还连着：断了连接它才会退出
    for (const socket of sockets) socket.destroy();
    silence.close();
    await rm(base, { recursive: true, force: true });
  }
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
