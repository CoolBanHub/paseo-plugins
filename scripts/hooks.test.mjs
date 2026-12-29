import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MIRRORS, PLUGIN_CHECKS, markersIn, mirrorsIn, pluginsIn, prePush, pushPlans, pushesIn, rootChecks, sharedTouched, stagedProblems } from "./hooks.mjs";

const NONE = "0000000000000000000000000000000000000000";
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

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

test("推送的内容：一行一个引用，删除分支的那一行没有提交可看", () => {
  const text = `refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 2222222222222222222222222222222222222222\n:(delete) ${NONE} refs/heads/old 3333333333333333333333333333333333333333\n\n`;
  assert.deepEqual(pushesIn(text), [{ local: "refs/heads/main", commit: "1".repeat(40), remote: "refs/heads/main", had: "2".repeat(40) }]);
  assert.deepEqual(pushesIn(""), []);
});

test("改动的文件里：哪些是插件，有没有碰到仓库自己的东西", () => {
  const isPlugin = (name) => name.startsWith("paseo-");
  assert.deepEqual(pluginsIn(["paseo-git/client/a.tsx", "paseo-git/AGENTS.md", "README.md", "ui-kit/index.tsx"], isPlugin), ["paseo-git"]);
  assert.equal(sharedTouched(["paseo-git/client/a.tsx", "README.md"]), false);
  assert.equal(sharedTouched(["scripts/hooks.mjs"]), true);
  assert.equal(sharedTouched(["ui-kit/index.tsx"]), true);
  assert.equal(sharedTouched(["README.md", "AGENTS.md"]), false);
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

// ---- pre-push -----------------------------------------------------------------------------------

/**
 * A git that answers from a table: what each commit holds, what the remote's main is, and which
 * top-level directories are plugins — the same ones in every commit, or `plugins[commit]` where given.
 */
function fakeGit({ holds, head, status = "", remoteMain, plugins = ["paseo-a", "paseo-b"], known = Object.keys(holds) }) {
  const refuse = () => {
    throw new Error("not there");
  };
  const read = (args) => {
    const [command, ...rest] = args;
    if (command === "rev-parse" && rest[0] === "HEAD") return `${head}\n`;
    if (command === "status") return status;
    // --verify --quiet origin/main: whether the remote's main is known here at all.
    if (command === "rev-parse") return remoteMain && known.includes(remoteMain) ? `${remoteMain}\n` : refuse();
    if (command === "cat-file") {
      const [object, path] = rest[1].split(":");
      const commit = object.replace("^{commit}", "");
      if (!known.includes(commit)) return refuse();
      if (!path) return "";
      const name = path.split("/")[0];
      return (Array.isArray(plugins) ? plugins : plugins[commit]).includes(name) ? "" : refuse();
    }
    if (command === "merge-base") return `${remoteMain}\n`;
    if (command === "diff") {
      const base = rest.at(-2), commit = rest.at(-1);
      if (base === EMPTY_TREE) return `${[...holds[commit]].join("\0")}\0`;
      return `${[...holds[commit]].filter((file) => !holds[base]?.includes(file)).join("\0")}\0`;
    }
    return refuse();
  };
  return read;
}

const isPlugin = (name) => name.startsWith("paseo-");

test("一次推送改了什么：更新已有的分支按远端现有的提交算，新分支按和 origin/main 的共同祖先算，同一个提交只算一次", () => {
  const read = fakeGit({
    head: "c3",
    remoteMain: "c1",
    holds: { c1: ["README.md", "paseo-a/a.txt"], c2: ["README.md", "paseo-a/a.txt", "paseo-b/b.txt"], c3: ["README.md", "paseo-a/a.txt", "paseo-b/b.txt", "scripts/x.mjs"] },
  });
  // c2 updates what the remote has (c1): only what it brings; c3 is a new branch, counted from what it has in common with origin/main.
  const line = (local, commit, remote, had) => `refs/heads/${local} ${commit} refs/heads/${remote} ${had}`;
  const plans = pushPlans([line("main", "c2", "main", "c1"), line("topic", "c3", "topic", NONE), line("topic", "c3", "topic", NONE)].join("\n"), { read, isPlugin });
  assert.deepEqual(
    plans.map(({ commit, files, plugins, shared }) => ({ commit, files, plugins, shared })),
    [
      { commit: "c2", files: ["paseo-b/b.txt"], plugins: ["paseo-b"], shared: true },
      { commit: "c3", files: ["paseo-b/b.txt", "scripts/x.mjs"], plugins: ["paseo-b"], shared: true },
    ],
  );
  // The remote branch pushed to is not main, and it is behind what it has in common with main: it is what that branch has that counts.
  const behind = pushPlans(line("main", "c2", "feature", "cF"), {
    read: fakeGit({ head: "c2", remoteMain: "c1", holds: { c1: ["README.md"], cF: ["README.md", "paseo-a/a.txt"], c2: ["README.md", "paseo-a/a.txt", "paseo-b/b.txt"] } }),
    isPlugin,
  });
  assert.deepEqual(behind.map(({ plugins }) => plugins), [["paseo-b"]]);

  // A docs-only commit brings nothing to run.
  const docs = pushPlans(line("main", "c4", "main", "c1"), {
    read: fakeGit({ head: "c4", remoteMain: "c1", holds: { c1: ["README.md"], c4: ["README.md", "docs/a.md"] } }),
    isPlugin,
  });
  assert.deepEqual(docs, [{ commit: "c4", files: ["docs/a.md"], plugins: [], shared: false }]);
});

test("远端那个提交本地已经没有时，按和 origin/main 的共同祖先算；连 origin/main 都没有时，提交里的全部文件都算改动", () => {
  const line = (local, commit, remote, had) => `refs/heads/${local} ${commit} refs/heads/${remote} ${had}`;
  const holds = { c1: ["paseo-a/a.txt"], c2: ["paseo-a/a.txt", "paseo-b/b.txt"] };
  const replaced = pushPlans(line("main", "c2", "main", "gone"), { read: fakeGit({ head: "c2", remoteMain: "c1", known: ["c1", "c2"], holds: { ...holds, gone: [] } }), isPlugin });
  assert.deepEqual(replaced[0].files, ["paseo-b/b.txt"]);
  const noRemote = pushPlans(line("main", "c2", "main", NONE), { read: fakeGit({ head: "c2", remoteMain: null, holds }), isPlugin });
  assert.deepEqual(noRemote[0], { commit: "c2", files: ["paseo-a/a.txt", "paseo-b/b.txt"], plugins: ["paseo-a", "paseo-b"], shared: true });
});

/** A tree for prePush to run in: the scripts the root checks are, and a plugin with its dependencies. */
function tree(t, { dependencies = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-hooks-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  for (const name of ["check-metadata.mjs", "sync-ui-kit.mjs", "check-ui-rules.mjs", "a.test.mjs"]) writeFileSync(join(dir, "scripts", name), "");
  for (const name of ["paseo-a", "paseo-b"]) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "paseo-plugin.json"), "{}");
    if (dependencies) mkdirSync(join(dir, name, "node_modules"));
  }
  return dir;
}

function recorder() {
  const ran = [];
  return {
    ran,
    run: (command, args, cwd) => {
      ran.push([command, ...args].join(" ") + ` @${cwd}`);
      return { code: 0, out: "", seconds: 0 };
    },
  };
}

test("推送前跑什么：改到的插件跑 typecheck 和 test，根目录的检查也跑；没碰插件的推送什么都不跑", async (t) => {
  const root = tree(t);
  const { ran, run } = recorder();
  const line = (commit, had) => `refs/heads/main ${commit} refs/heads/main ${had}`;
  const holds = { [NONE]: [], b1: ["README.md", "paseo-a/a.txt", "paseo-b/b.txt"], b2: ["README.md", "paseo-a/a.txt", "paseo-b/b.txt"], b3: ["README.md", "paseo-a/a.txt", "paseo-b/b.txt", "docs/x.md"] };
  const readFor = (head, files) => {
    const base = fakeGit({ head, remoteMain: null, holds });
    return (args) => (args[0] === "diff" ? `${files.join("\0")}\0` : base(args));
  };
  assert.equal(await prePush(root, line("b2", "b1"), { read: readFor("b2", ["paseo-a/a.txt"]), run, log: () => {}, warn: () => {} }), 0);
  assert.deepEqual(ran, [
    ...rootChecks(root).map(([command, args]) => [command, ...args].join(" ") + ` @${root}`),
    ...PLUGIN_CHECKS.map(([command, args]) => [command, ...args].join(" ") + ` @${join(root, "paseo-a")}`),
  ]);
  ran.length = 0;
  assert.equal(await prePush(root, line("b3", "b2"), { read: readFor("b3", ["docs/x.md"]), run, log: () => {}, warn: () => {} }), 0);
  assert.deepEqual(ran, []);
});

test("改到几个插件就几个同时查，一次最多核数那么多；每个插件自己的 typecheck 和 test 还是有先有后的", async (t) => {
  const root = tree(t);
  const { ran, run } = recorder();
  // Both plugins are what the push brings: counted from the empty tree, as for a branch the remote does not have.
  const read = fakeGit({ head: "b1", remoteMain: null, holds: { [NONE]: [], b1: ["README.md", "paseo-a/a.txt", "paseo-b/b.txt"] } });
  const line = `refs/heads/main b1 refs/heads/main ${NONE}`;
  /** What the plugins' checks did, in the order they started. */
  const started = () =>
    ran
      .map((entry) => [entry.endsWith("paseo-a") ? "paseo-a" : entry.endsWith("paseo-b") ? "paseo-b" : null, entry.includes("typecheck") ? "typecheck" : "test"])
      .filter(([plugin]) => plugin !== null)
      .map(([plugin, check]) => `${plugin} ${check}`);
  // Room for both: every plugin's typecheck starts before any plugin's test does — none waits for another.
  assert.equal(await prePush(root, line, { read, run, atOnce: () => 8, log: () => {}, warn: () => {} }), 0);
  assert.deepEqual(started(), ["paseo-a typecheck", "paseo-b typecheck", "paseo-a test", "paseo-b test"]);
  // Room for one: a plugin is done with before the next begins.
  ran.length = 0;
  assert.equal(await prePush(root, line, { read, run, atOnce: () => 1, log: () => {}, warn: () => {} }), 0);
  assert.deepEqual(started(), ["paseo-a typecheck", "paseo-a test", "paseo-b typecheck", "paseo-b test"]);
});

test("要推送的那个提交里新增的插件，工作树里还没有它的目录：照样认出来，照样查", async (t) => {
  const root = tree(t);
  const copy = tree(t);
  const { ran, run } = recorder();
  const holds = { b1: ["README.md", "paseo-a/a.txt"], b2: ["README.md", "paseo-a/a.txt", "paseo-new/x.txt"] };
  // Only b2 knows paseo-new; b1, which is what the working tree is at, does not.
  const read = fakeGit({ head: "b1", remoteMain: null, holds, plugins: { b1: ["paseo-a", "paseo-b"], b2: ["paseo-a", "paseo-b", "paseo-new"] } });
  const line = "refs/heads/main b2 refs/heads/main b1";
  assert.deepEqual(pushPlans(line, { read }).map(({ plugins, shared }) => ({ plugins, shared })), [{ plugins: ["paseo-new"], shared: true }]);
  assert.equal(await prePush(root, line, { read, run, copy: () => copy, install: () => true, remove: () => {}, log: () => {}, warn: () => {} }), 0);
  assert.ok(ran.some((entry) => entry === "npm test @" + join(copy, "paseo-new")), ran.join("\n"));
  assert.ok(!ran.some((entry) => entry.endsWith(join(copy, "paseo-a"))), ran.join("\n"));
});

test("工作树不是要推送的那个提交、有没提交的改动、没装依赖：有一样就对不上，把那个提交导出到临时目录来查，查完删掉；都满足才在原地查", async (t) => {
  const holds = { [EMPTY_TREE]: [], b1: ["README.md", "paseo-a/a.txt"], b2: ["README.md", "paseo-a/a.txt"] };
  const line = (commit, had) => `refs/heads/main ${commit} refs/heads/main ${had}`;

  /** One push of b2, with the working tree as described. Says what became of the copy, what was said, and where each check ran. */
  const attempt = async ({ head, status, dependencies, installs = true, outcome = () => ({ code: 0, out: "", seconds: 0 }) }) => {
    const root = tree(t, { dependencies });
    const copy = tree(t);
    const calls = [];
    const said = [];
    const ran = [];
    const failed = await prePush(root, line("b2", NONE), {
      read: fakeGit({ head, status, remoteMain: null, known: ["b1", "b2"], holds }),
      run: (command, args, cwd) => {
        ran.push([command, ...args].join(" ") + ` @${cwd}`);
        return outcome(command, args);
      },
      copy: (commit) => {
        calls.push(`copy ${commit}`);
        return copy;
      },
      install: (dir) => {
        calls.push(`install ${dir === join(copy, "paseo-a") ? "paseo-a in the copy" : dir}`);
        return installs;
      },
      remove: (dir) => calls.push(dir === copy ? "remove the copy" : `remove somewhere else: ${dir}`),
      log: (text) => said.push(text),
      warn: (text) => said.push(text),
    });
    return { failed, calls, said, ran, root, copy };
  };
  const why = ({ said }) => said.find((text) => text.includes("导出一份到临时目录来查："))?.split("来查：")[1];
  const exported = ["copy b2", "install paseo-a in the copy", "remove the copy"];

  // The working tree is another commit, and has an uncommitted change, and has no dependencies: all three are said.
  const all = await attempt({ head: "b1", status: " M paseo-a/a.txt\n", dependencies: false });
  assert.equal(all.failed, 0);
  assert.deepEqual(all.calls, exported);
  assert.equal(why(all), "工作树里有没提交的改动，工作树不是这个提交，有的插件还没装依赖");
  assert.ok(all.ran.every((entry) => entry.endsWith(`@${all.copy}`) || entry.includes(`@${join(all.copy, "scripts")}`) || entry.endsWith(`@${join(all.copy, "paseo-a")}`)), all.ran.join("\n"));

  // Each one on its own is enough.
  const otherCommit = await attempt({ head: "b1", status: "", dependencies: true });
  assert.deepEqual(otherCommit.calls, exported);
  assert.equal(why(otherCommit), "工作树不是这个提交");
  const dirty = await attempt({ head: "b2", status: " M paseo-a/a.txt\n", dependencies: true });
  assert.deepEqual(dirty.calls, exported);
  assert.equal(why(dirty), "工作树里有没提交的改动");
  const noDependencies = await attempt({ head: "b2", status: "", dependencies: false });
  assert.deepEqual(noDependencies.calls, exported);
  assert.equal(why(noDependencies), "有的插件还没装依赖");

  // The working tree is the commit, clean, with the dependencies: checked where it is, nothing copied.
  const inPlace = await attempt({ head: "b2", status: "", dependencies: true });
  assert.equal(inPlace.failed, 0);
  assert.deepEqual(inPlace.calls, []);
  assert.equal(why(inPlace), undefined);
  // Said first, on stderr — what a tool that ran git keeps when the push did not go — that checks are being run; and last that they passed.
  assert.equal(inPlace.said[0], "pre-push：推送前先在本机把检查跑一遍（和 CI 同一套），通常要一两分钟，不是在连网，请等它跑完。");
  assert.equal(inPlace.said.at(-1), "pre-push：检查都过了，接着推送。");
  assert.deepEqual(
    inPlace.ran.map((entry) => entry.split(" @")[1]),
    [inPlace.root, inPlace.root, inPlace.root, inPlace.root, join(inPlace.root, "paseo-a"), join(inPlace.root, "paseo-a")],
  );

  // When the dependencies cannot be installed, that plugin is not checked at all: it is said, and it counts.
  const notInstalled = await attempt({ head: "b2", status: "", dependencies: false, installs: false });
  assert.deepEqual(notInstalled.calls, exported);
  assert.equal(notInstalled.failed, 1);
  assert.equal(notInstalled.ran.length, rootChecks(notInstalled.copy).length);
  assert.ok(notInstalled.ran.every((entry) => entry.endsWith(`@${notInstalled.copy}`)), notInstalled.ran.join("\n"));
  assert.ok(notInstalled.said.includes("  ✗ paseo-a：npm ci 没通过，依赖装不上，这个插件的检查没有做"), notInstalled.said.join("\n"));
  // The verdict on stderr names the check from the top: a tool shows its first lines.
  assert.match(notInstalled.said.at(-1), /^pre-push：推送被本机的推送前检查拦下了，还没有推到远端，不是网络问题。没通过的检查：\n {2}- paseo-a：npm ci\n/);

  // A check that fails is said with its output, and counts.
  let broken;
  const failing = await attempt({ head: "b2", status: "", dependencies: true, outcome: (command, args) => (args.includes("test") ? { code: 1, out: "not ok 1 - it broke", seconds: 0 } : { code: 0, out: "", seconds: 0 }) });
  assert.equal(failing.failed, 1);
  assert.ok(failing.said.some((text) => text.includes("✗ paseo-a：npm test 没通过") && text.includes("not ok 1 - it broke")), failing.said.join("\n"));
  assert.match(failing.said.at(-1), /^pre-push：推送被本机的推送前检查拦下了.*\n {2}- paseo-a：npm test\n/);
  assert.ok(failing.said.at(-1).includes(`只想重跑检查、不推送：echo "refs/heads/main b2 refs/heads/main ${NONE}" | node scripts/hooks.mjs pre-push`), failing.said.join("\n"));
  const twice = await attempt({ head: "b2", status: "", dependencies: true, outcome: () => ({ code: 2, out: "no", seconds: 0 }) });
  assert.equal(twice.failed, rootChecks(twice.root).length + PLUGIN_CHECKS.length);
  // Every check that failed is in the verdict, the root ones by where they run.
  assert.equal(twice.said.at(-1).split("\n").filter((line) => line.startsWith("  - ")).length, rootChecks(twice.root).length + PLUGIN_CHECKS.length);
  assert.ok(twice.said.at(-1).includes("  - 根目录：node scripts/check-metadata.mjs") && twice.said.at(-1).includes("  - paseo-a：npm test"), twice.said.join("\n"));
});

// ---- the hooks, as git runs them ----------------------------------------------------------------

/** A stub plugin's package.json: its two checks write where they ran to the log; its test fails while a file named `fail` is there. */
const manifest = (name) =>
  `${JSON.stringify({
    name,
    scripts: {
      typecheck: `node -e "require('node:fs').appendFileSync(process.env.HOOK_LOG, 'typecheck ${name} ' + process.cwd() + '\\n')"`,
      test: `node -e "require('node:fs').appendFileSync(process.env.HOOK_LOG, 'test ${name} ' + process.cwd() + '\\n'); process.exit(require('node:fs').existsSync('fail') ? 1 : 0)"`,
    },
  })}\n`;

/** A small repository with two plugins, what the root checks stand in for, the hooks, and a bare remote next to it. Every check writes where it ran to one log. */
function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-hooks-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "hook.log");
  // By its real path: that is what the checks report as where they ran (/var is a link on macOS).
  const repo = realpathSync((mkdirSync(join(dir, "repo")), join(dir, "repo")));
  // Nothing here may reach the network: npm, should it be run, only looks in its cache.
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", NPM_CONFIG_OFFLINE: "true", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", HOOK_LOG: log };
  const git = (args, cwd = repo, more = {}) => {
    const done = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...env, ...more } });
    assert.equal(done.status, 0, `git ${args.join(" ")}\n${done.stdout}${done.stderr}`);
    return done.stdout;
  };
  const tryGit = (args, more = {}) => {
    const done = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...env, ...more } });
    return { code: done.status, out: `${done.stdout}${done.stderr}` };
  };
  const putIn = (base, path, text) => {
    mkdirSync(join(base, path, ".."), { recursive: true });
    writeFileSync(join(base, path), text);
  };
  const put = (path, text) => putIn(repo, path, text);
  git(["init", "-q", "--bare", "-b", "main", join(dir, "origin.git")], dir);
  git(["init", "-q", "-b", "main"]);
  for (const name of ["paseo-a", "paseo-b"]) {
    put(`${name}/paseo-plugin.json`, "{}\n");
    mkdirSync(join(repo, name, "node_modules"));
    put(`${name}/package.json`, manifest(name));
    put(`${name}/notes.md`, `${name}\n`);
  }
  mkdirSync(join(repo, "scripts"));
  for (const name of ["check-metadata.mjs", "sync-ui-kit.mjs", "check-ui-rules.mjs"]) {
    put(`scripts/${name}`, `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.HOOK_LOG, "${name} " + process.cwd() + "\\n");\n`);
  }
  copyFileSync(new URL("./hooks.mjs", import.meta.url), join(repo, "scripts", "hooks.mjs"));
  put("scripts/a.test.mjs", `import test from "node:test";\ntest("stands in for the repository's own tests", () => {});\n`);
  mkdirSync(join(repo, ".githooks"));
  for (const name of ["pre-commit", "pre-push"]) {
    copyFileSync(new URL(`../.githooks/${name}`, import.meta.url), join(repo, ".githooks", name));
    chmodSync(join(repo, ".githooks", name), 0o755);
  }
  put(".node-version", `${process.versions.node}\n`);
  git(["config", "core.hooksPath", ".githooks"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  git(["remote", "add", "origin", join(dir, "origin.git")]);
  /** Commits what is in the working tree; says how the commit came out, for the ones that are meant to be refused. */
  const commit = (message, more = {}) => {
    git(["add", "-A"]);
    return tryGit(["commit", "-q", "-m", message], more);
  };
  /** What the checks wrote since the last look. */
  let seen = 0;
  const since = () => {
    const all = readFileSync(log, "utf8");
    const fresh = all.slice(seen);
    seen = all.length;
    return fresh;
  };
  git(["push", "-q", "-u", "origin", "main"]);
  return {
    repo,
    dir,
    log,
    git,
    tryGit,
    commit,
    put,
    putIn,
    since,
    env,
    /** Takes paseo-a's dependencies away, as in a checkout where they were never installed; git does not track the directory. */
    rmDeps: () => rmSync(join(repo, "paseo-a", "node_modules"), { recursive: true, force: true }),
  };
}

test("钩子在真的 git 里：提交前拦冲突标记和镜像地址，推送前只查改到的插件，查的是要推送的那个提交，不过就不推", { timeout: 120_000 }, (t) => {
  const r = repository(t);
  // The first push brought everything: both plugins, and the root checks.
  const first = r.since();
  for (const name of ["paseo-a", "paseo-b"]) assert.ok(first.includes(`test ${name} ${join(r.repo, name)}`), first);
  assert.ok(first.includes("check-metadata.mjs " + r.repo), first);

  // ---- pre-commit
  r.put("src/merge.ts", "const a = 1;\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n");
  let done = r.commit("a merge left in the file");
  assert.notEqual(done.code, 0);
  assert.match(done.out, /✗ src\/merge\.ts 里还有合并冲突标记：<<<<<<< HEAD/);
  assert.match(done.out, /里还有合并冲突标记：>>>>>>> branch/);
  assert.match(done.out, /SKIP_GIT_HOOKS=1 git commit/);
  assert.match(done.out, /pre-commit：提交被本机的提交前检查拦下了，没有提交成/);
  assert.equal(r.git(["rev-parse", "--short", "HEAD"]).trim(), r.git(["rev-parse", "--short", "origin/main"]).trim(), "the commit was not made");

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
  // The lock file was only there for that; from here on no plugin has one, so nothing to install.
  // paseo-a changes for real in the same commit: what a push changes is what differs between what the remote has and what it will have, not what any commit in between did. (The lock file, added and removed again, is nothing.)
  rmSync(join(r.repo, "paseo-a", "package-lock.json"));
  r.put("paseo-a/notes.md", "paseo-a with a change to push\n");
  r.commit("the lock file was only there for the check; paseo-a changes");

  // What was already committed is not the next commit's doing: changing another line of that file passes.
  r.put("docs/说明 书.md", "# 标题改了\n<<<<<<< HEAD\n");
  done = r.commit("another line of a file that already had a marker");
  assert.equal(done.code, 0, done.out);

  // ---- pre-push: only what the push changes, in place when the working tree is what is pushed
  let ran = r.since();
  r.git(["push", "-q", "origin", "main"]);
  ran = r.since();
  assert.ok(ran.includes("test paseo-a " + join(r.repo, "paseo-a")), ran);
  assert.ok(!ran.includes("test paseo-b"), ran);
  assert.ok(ran.includes("check-ui-rules.mjs " + r.repo), ran);

  r.put("README.md", "# the repository\n");
  r.commit("docs only");
  r.git(["push", "-q", "origin", "main"]);
  assert.equal(r.since(), "");

  r.put("scripts/notes.md", "the scripts' own folder\n");
  r.commit("scripts only");
  r.git(["push", "-q", "origin", "main"]);
  ran = r.since();
  assert.ok(ran.includes("check-metadata.mjs " + r.repo) && !ran.includes("test paseo-"), ran);

  // A plugin whose test fails: the push does not go, and the remote keeps what it had.
  const remote = join(r.dir, "origin.git");
  const before = r.git(["rev-parse", "main"], remote).trim();
  r.put("paseo-b/fail", "");
  r.commit("a change that breaks paseo-b's tests");
  done = r.tryGit(["push", "origin", "main"]);
  assert.notEqual(done.code, 0);
  assert.match(done.out, /✗ paseo-b：npm test 没通过/);
  // What git's stderr holds: the verdict, from the top, then the ways on.
  assert.match(done.out, /pre-push：推送被本机的推送前检查拦下了，还没有推到远端，不是网络问题。没通过的检查：\n {2}- paseo-b：npm test\n/);
  assert.match(done.out, /SKIP_GIT_HOOKS=1 git push/);
  assert.match(done.out, /只想重跑检查、不推送：echo "refs\/heads\/main [0-9a-f]{40} refs\/heads\/main [0-9a-f]{40}" \| node scripts\/hooks\.mjs pre-push/);
  assert.equal(r.git(["rev-parse", "main"], remote).trim(), before);

  // ---- pre-push: what is checked is the pushed commit, not the working tree
  rmSync(join(r.repo, "paseo-b", "fail"));
  r.commit("paseo-b passes again");
  r.git(["push", "-q", "origin", "main"]);
  r.put("paseo-a/notes.md", "paseo-a with an uncommitted change\n");
  r.put("paseo-b/notes.md", "paseo-b committed\n");
  r.git(["add", "paseo-b"]);
  done = r.tryGit(["commit", "-q", "-m", "paseo-b only"]);
  assert.equal(done.code, 0, done.out);
  done = r.tryGit(["push", "origin", "main"]);
  assert.equal(done.code, 0, done.out);
  ran = r.since();
  assert.match(done.out, /导出一份到临时目录来查：工作树里有没提交的改动\n/);
  assert.match(ran, /test paseo-b \/.*paseo-hooks-.*\/paseo-b/);
  assert.ok(!ran.includes("test paseo-a"), ran);

  // With the switch set the hook says so, and the push goes without a check.
  r.git(["add", "paseo-a"]);
  done = r.tryGit(["commit", "-q", "-m", "paseo-a, to be pushed without the checks"]);
  assert.equal(done.code, 0, done.out);
  done = r.tryGit(["push", "origin", "main"], { SKIP_GIT_HOOKS: "1" });
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /SKIP_GIT_HOOKS=1：没有做 pre-push 的检查/);
  assert.equal(r.since(), "");
  assert.equal(r.git(["rev-parse", "main"], remote).trim(), r.git(["rev-parse", "HEAD"]).trim());

  // ---- a new branch that brings nothing, and a deletion
  r.git(["push", "-q", "origin", "HEAD:refs/heads/topic"]);
  assert.equal(r.since(), "");
  r.git(["push", "-q", "origin", ":refs/heads/topic"]);
  assert.equal(r.since(), "");

  // ---- pre-push: the working tree is the commit and clean, but a plugin's dependencies are not there
  r.put("paseo-a/notes.md", "paseo-a, pushed without its dependencies\n");
  r.commit("paseo-a once more");
  r.rmDeps();
  done = r.tryGit(["push", "origin", "main"]);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /导出一份到临时目录来查：有的插件还没装依赖\n/);
  ran = r.since();
  assert.match(ran, /test paseo-a \/.*paseo-hooks-.*\/paseo-a/);
  mkdirSync(join(r.repo, "paseo-a", "node_modules"));

  // ---- pre-push: a lock file npm cannot read: said, that plugin is left unchecked, and the push does not go
  r.put("paseo-a/package-lock.json", "{ not a lock file\n");
  r.rmDeps();
  r.commit("a lock file npm cannot read");
  done = r.tryGit(["push", "origin", "main"]);
  assert.notEqual(done.code, 0);
  assert.match(done.out, /✗ paseo-a：npm ci 没通过，依赖装不上，这个插件的检查没有做/);
  assert.match(done.out, /pre-push：推送被本机的推送前检查拦下了，还没有推到远端，不是网络问题。没通过的检查：\n {2}- paseo-a：npm ci\n/);
  assert.doesNotMatch(done.out, /paseo-a：npm (run typecheck|test)/);
  assert.equal(r.git(["rev-parse", "main"], remote).trim(), r.git(["rev-parse", "HEAD~1"]).trim());
  rmSync(join(r.repo, "paseo-a", "package-lock.json"));
  mkdirSync(join(r.repo, "paseo-a", "node_modules"));
  r.commit("the unreadable lock file is gone");

  // ---- pre-push: clean, with the dependencies, but one commit ahead of what is pushed
  r.put("paseo-a/notes.md", "paseo-a, pushed now\n");
  r.commit("paseo-a first");
  r.put("paseo-b/notes.md", "paseo-b, left for the next push\n");
  r.commit("paseo-b after it");
  done = r.tryGit(["push", "-q", "origin", "HEAD~1:refs/heads/main"]);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /导出一份到临时目录来查：工作树不是这个提交\n/);
  ran = r.since();
  assert.match(ran, /test paseo-a \/.*paseo-hooks-.*\/paseo-a/);
  assert.ok(!ran.includes("test paseo-b"), ran);
  assert.equal(r.git(["rev-parse", "main"], remote).trim(), r.git(["rev-parse", "HEAD~1"]).trim());
  // What is left is pushed afterwards, and checked where it is.
  r.git(["push", "-q", "origin", "main"]);
  ran = r.since();
  assert.ok(ran.includes("test paseo-b " + join(r.repo, "paseo-b")) && !ran.includes("test paseo-a"), ran);

  // ---- a remote branch other than main, behind: what the push adds to what that branch has is what is checked, not what it has in common with main
  r.git(["push", "-q", "origin", "HEAD~2:refs/heads/feature"]);
  assert.equal(r.since(), "");
  r.put("paseo-b/notes.md", "paseo-b, once more\n");
  r.commit("paseo-b once more");
  r.git(["push", "-q", "origin", "HEAD:refs/heads/feature"]);
  ran = r.since();
  assert.ok(ran.includes("test paseo-a " + join(r.repo, "paseo-a")) && ran.includes("test paseo-b " + join(r.repo, "paseo-b")), ran);

  // ---- a plugin that only the pushed branch has: the working tree, on main, does not know the directory yet
  r.git(["checkout", "-q", "-b", "with-a-new-plugin"]);
  r.putIn(r.repo, "paseo-new/paseo-plugin.json", "{}\n");
  r.putIn(r.repo, "paseo-new/package.json", manifest("paseo-new"));
  r.commit("a new plugin, on its own branch");
  const tip = r.git(["rev-parse", "HEAD"]).trim();
  r.git(["checkout", "-q", "main"]);
  assert.ok(!existsSync(join(r.repo, "paseo-new")), "the working tree is back on main, without the new plugin");
  done = r.tryGit(["push", "-q", "origin", "with-a-new-plugin"]);
  assert.equal(done.code, 0, done.out);
  ran = r.since();
  // Nothing ran where the working tree is: it is on main, which has neither the new plugin nor the last paseo-b change.
  assert.match(ran, /test paseo-new \/.*paseo-hooks-.*\/paseo-new/);
  assert.match(ran, /test paseo-b \/.*paseo-hooks-.*\/paseo-b/);
  assert.ok(!ran.includes(` ${r.repo}`), ran);
  assert.equal(r.git(["rev-parse", "with-a-new-plugin"], remote).trim(), tip);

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
