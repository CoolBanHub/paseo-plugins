import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { MIRRORS, markersIn, mirrorsIn, stagedProblems } from "./hooks.mjs";

// ---- what is looked for -------------------------------------------------------------------------

test("锁文件里的国内镜像地址认得出来，npm 官方源不算", () => {
  assert.deepEqual(mirrorsIn('{"resolved": "https://registry.npmjs.org/react/-/react-18.0.0.tgz"}'), []);
  for (const host of MIRRORS) assert.deepEqual(mirrorsIn(`"resolved": "https://${host}/react/-/react-18.0.0.tgz"`), [host]);
  assert.deepEqual(mirrorsIn("https://registry.npmmirror.com/a https://registry.npmjs.org/b https://registry.npmmirror.com/c"), ["registry.npmmirror.com"]);
});

test("合并冲突标记：只认这次提交新加的行，文件里早就有的、单独一行等号、加在文字中间的都不算", () => {
  const diff = [
    "diff --git a/src/merge.ts b/src/merge.ts",
    "--- a/src/merge.ts",
    "+++ b/src/merge.ts",
    "@@ -1 +1,5 @@",
    " context",
    "+<<<<<<< HEAD",
    "+ours",
    "+=======",
    "+||||||| merged common ancestors",
    "+>>>>>>> branch",
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1,2 +1,3 @@",
    " <<<<<<< already there before this commit",
    "+# =======",
    "+see >>>>>>> and <<<<<<< inside a sentence",
    "diff --git a/logo.png b/logo.png",
    "Binary files a/logo.png and b/logo.png differ",
  ].join("\n");
  assert.deepEqual(markersIn(diff), [
    { file: "src/merge.ts", text: "<<<<<<< HEAD" },
    { file: "src/merge.ts", text: "||||||| merged common ancestors" },
    { file: "src/merge.ts", text: ">>>>>>> branch" },
  ]);
  assert.deepEqual(markersIn(""), []);
});

// ---- pre-commit ---------------------------------------------------------------------------------

test("暂存区里的问题：锁文件指向镜像、新加的冲突标记，各说一条；名字里的空格和汉字原样传给 git", () => {
  const asked = [];
  const answers = {
    "diff --cached --name-only -z --diff-filter=ACMR": "paseo-git/package-lock.json\0docs/说明 书.md\0",
    "show :paseo-git/package-lock.json": '"resolved": "https://registry.npmmirror.com/x/-/x-1.0.0.tgz"',
    "diff --cached --no-color -U0 --diff-filter=ACMR": ["+++ b/docs/说明 书.md", "@@ -0,0 +1,1 @@", "+<<<<<<< HEAD"].join("\n"),
  };
  const read = (args) => {
    asked.push(args.join(" "));
    const answer = answers[args.join(" ")];
    if (answer === undefined) throw new Error(`not asked: ${args.join(" ")}`);
    return answer;
  };
  assert.deepEqual(stagedProblems("/repo", { read }), [
    "paseo-git/package-lock.json 里有国内镜像地址（registry.npmmirror.com）。请用 npm 官方源重新生成：npm install --registry=https://registry.npmjs.org",
    "docs/说明 书.md 里还有合并冲突标记：<<<<<<< HEAD",
  ]);
  assert.deepEqual(asked[1], "show :paseo-git/package-lock.json");
});

test("暂存区干净时什么都不说", () => {
  const read = (args) => (args.includes("--name-only") ? "README.md\0" : ["+++ b/README.md", "+# 标题", "+=======", "+正文"].join("\n"));
  assert.deepEqual(stagedProblems("/repo", { read }), []);
});

test("用法：只认 pre-commit，别的名字不说", async () => {
  const { main } = await import("./hooks.mjs");
  await assert.rejects(main(["pre-push"]), /用法：node scripts\/hooks\.mjs pre-commit/);
});

// ---- the hook, as git runs it -------------------------------------------------------------------

/** A stub plugin's package.json: its test writes where it ran to the log, and fails while a file named `fail` is there. */
const manifest = (name) =>
  `${JSON.stringify({
    name,
    scripts: {
      test: `node -e "require('node:fs').appendFileSync(process.env.HOOK_LOG, 'test ${name} ' + process.cwd() + '\\n'); process.exit(require('node:fs').existsSync('fail') ? 1 : 0)"`,
    },
  })}\n`;

/** A small repository with the commit hook in place, a bare remote next to it, and one log every check would write to. */
function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-hooks-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "hook.log");
  mkdirSync(join(dir, "repo"));
  // By its real path: that is what git reports as the repository (/var is a link on macOS).
  const repo = realpathSync(join(dir, "repo"));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", HOOK_LOG: log };
  const git = (args, cwd = repo) => {
    const done = spawnSync("git", args, { cwd, encoding: "utf8", env });
    assert.equal(done.status, 0, `git ${args.join(" ")}\n${done.stdout}${done.stderr}`);
    return done.stdout;
  };
  /** Says how the command came out, for the ones that are meant to be refused. */
  const tryGit = (args, more = {}) => {
    const done = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...env, ...more } });
    return { code: done.status, out: `${done.stdout}${done.stderr}` };
  };
  const putIn = (base, path, text) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
  };
  const put = (path, text) => putIn(repo, path, text);
  const remote = join(dir, "origin.git");
  git(["init", "-q", "--bare", "-b", "main", remote], dir);
  git(["init", "-q", "-b", "main"]);
  put("scripts/hooks.mjs", readFileSync(new URL("./hooks.mjs", import.meta.url)));
  mkdirSync(join(repo, ".githooks"));
  copyFileSync(new URL("../.githooks/pre-commit", import.meta.url), join(repo, ".githooks", "pre-commit"));
  chmodSync(join(repo, ".githooks", "pre-commit"), 0o755);
  put("README.md", "# the repository\n");
  git(["config", "core.hooksPath", ".githooks"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  git(["remote", "add", "origin", remote]);
  /** Commits what is in the working tree; says how the commit came out. */
  const commit = (message, more = {}) => {
    git(["add", "-A"]);
    return tryGit(["commit", "-q", "-m", message], more);
  };
  return { dir, repo, git, tryGit, put, putIn, commit, env, remote, log };
}

test("钩子在真的 git 里：提交前拦冲突标记和镜像地址；推送前什么都不跑，插件的测试不过也照推", { timeout: 60_000 }, (t) => {
  const r = repository(t);

  // ---- pre-commit
  const head = r.git(["rev-parse", "HEAD"]);
  r.put("src/merge.ts", "const a = 1;\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n");
  let done = r.commit("a merge left in the file");
  assert.notEqual(done.code, 0);
  assert.match(done.out, /✗ src\/merge\.ts 里还有合并冲突标记：<<<<<<< HEAD/);
  assert.match(done.out, /里还有合并冲突标记：>>>>>>> branch/);
  assert.match(done.out, /pre-commit：提交被本机的提交前检查拦下了，没有提交成/);
  assert.match(done.out, /SKIP_GIT_HOOKS=1 git commit/);
  assert.equal(r.git(["rev-parse", "HEAD"]), head, "the commit was not made");

  r.put("src/merge.ts", "const a = 1;\n");
  r.put("paseo-a/package-lock.json", '{\n  "packages": { "node_modules/x": { "resolved": "https://registry.npmmirror.com/x/-/x-1.0.0.tgz" } }\n}\n');
  done = r.commit("a lock file from a mirror");
  assert.notEqual(done.code, 0);
  assert.match(done.out, /✗ paseo-a\/package-lock\.json 里有国内镜像地址（registry\.npmmirror\.com）/);
  assert.doesNotMatch(done.out, /冲突标记/);

  r.put("paseo-a/package-lock.json", '{\n  "packages": { "node_modules/x": { "resolved": "https://registry.npmjs.org/x/-/x-1.0.0.tgz" } }\n}\n');
  r.put("docs/说明 书.md", "# 标题\n\n=======\n正文里有 >>>>>>> 和 <<<<<<<\n");
  done = r.commit("clean: a lock file from the registry, a heading, markers inside a sentence");
  assert.equal(done.code, 0, done.out);
  assert.doesNotMatch(done.out, /✗/);

  r.put("docs/说明 书.md", "# 标题\n<<<<<<< HEAD\n");
  done = r.commit("a marker in a file whose name has a space and Chinese in it");
  assert.notEqual(done.code, 0);
  assert.match(done.out, /✗ docs\/说明 书\.md 里还有合并冲突标记/);
  done = r.commit("the same, left in on purpose", { SKIP_GIT_HOOKS: "1" });
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /SKIP_GIT_HOOKS=1：没有做 pre-commit 的检查/);

  // What was already committed is not the next commit's doing: changing another line of that file passes.
  r.put("docs/说明 书.md", "# 标题改了\n<<<<<<< HEAD\n");
  done = r.commit("another line of a file that already had a marker");
  assert.equal(done.code, 0, done.out);

  // ---- nothing before a push: no hook is there to run, and a push goes as it is
  assert.ok(!existsSync(new URL("../.githooks/pre-push", import.meta.url)), "there is no pre-push hook in the repository");
  r.put("paseo-a/paseo-plugin.json", "{}\n");
  r.put("paseo-a/package.json", manifest("paseo-a"));
  r.put("paseo-a/fail", "");
  r.commit("a plugin whose test fails");
  done = r.tryGit(["push", "origin", "main"]);
  assert.equal(done.code, 0, done.out);
  assert.equal(r.git(["rev-parse", "main"], r.remote).trim(), r.git(["rev-parse", "HEAD"]).trim(), "推送没有检查，直接推上去了");
  assert.ok(!existsSync(r.log), "什么检查都没有跑");

  // ---- in a linked worktree, where nothing was set: the setting is the repository's
  const linked = join(r.dir, "linked");
  r.git(["worktree", "add", "-q", "-b", "linked", linked, "main"]);
  r.putIn(linked, "src/linked.ts", "const a = 1;\n<<<<<<< HEAD\n");
  const added = spawnSync("git", ["add", "-A"], { cwd: linked, env: r.env });
  assert.equal(added.status, 0, String(added.stderr));
  const tried = spawnSync("git", ["commit", "-q", "-m", "a marker in a linked worktree"], { cwd: linked, encoding: "utf8", env: r.env });
  assert.notEqual(tried.status, 0);
  assert.match(`${tried.stdout}${tried.stderr}`, /✗ src\/linked\.ts 里还有合并冲突标记/);
});
