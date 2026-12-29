import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// What runs before a commit is made and before anything is pushed, so that what CI would refuse
// is caught before it gets there:
//
//   pre-commit   (a second)   conflict markers this commit adds to a file
//                             a lock file that points at a mirror instead of the npm registry
//   pre-push                  for each plugin the push changes: npm run typecheck, npm test
//                             and the root checks, whenever a plugin, scripts/ or ui-kit/ changed;
//                             the plugins are checked at once, so it takes the longest one, not
//                             the sum of them
//
// What the push changes is what differs between what the remote branch has and the commit pushed
// to it, not what the commits in between did.
//
// The hooks in .githooks/ only hand over to this file:
//
//   git config core.hooksPath .githooks      once per repository: its worktrees share the setting,
//                                             and each runs the copy it has checked out
//   SKIP_GIT_HOOKS=1 git commit …            to leave a hook out, knowingly
//
// To try the push checks without pushing:
//
//   echo "refs/heads/main $(git rev-parse HEAD) refs/heads/main $(git rev-parse origin/main)" | node scripts/hooks.mjs pre-push

// ---- what is looked for -------------------------------------------------------------------------

/**
 * Where a lock file must not point. A lock file generated against a mirror writes the mirror's
 * address into every `resolved`, and everyone who then runs `npm ci` — other people, CI — is made
 * to go there too.
 */
export const MIRRORS = ["registry.npmmirror.com", "registry.npm.taobao.org", "registry.cnpmjs.org", "mirrors.cloud.tencent.com", "mirrors.huaweicloud.com", "mirrors.aliyun.com"];
const LOCK_FILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json)$/;

/** The mirrors a lock file points at. */
export const mirrorsIn = (text) => MIRRORS.filter((host) => text.includes(host));

/** What a merge leaves in a file, at the start of a line: ours, theirs, and the base when the diff is in three ways. */
const MARKER = /^\+(?:<<<<<<< |>>>>>>> |\|\|\|\|\|\|\| )/;

/**
 * The conflict markers a staged diff adds, each with the file it is in. Only the lines this commit
 * adds are looked at: what was already there is not this commit's doing, and a line of `=======`
 * alone is a heading as often as a marker.
 */
export function markersIn(diff) {
  const found = [];
  let file = null;
  for (const line of diff.split("\n")) {
    // After a name with spaces in it git puts a tab, to say where the name ends.
    if (line.startsWith("+++ ")) file = line.slice(6).replace(/\t$/, "");
    else if (file && line.startsWith("+") && MARKER.test(line)) found.push({ file, text: line.slice(1).trimEnd() });
  }
  return found;
}

/** What is being pushed, from the lines git gives the pre-push hook on stdin: a local ref, its commit, the remote ref, and what the remote has. A deletion has no commit to look at. */
export function pushesIn(text) {
  return text
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length === 4 && !/^0+$/.test(fields[1]))
    .map(([local, commit, remote, had]) => ({ local, commit, remote, had }));
}

/** The top-level directories a change touches. */
const topsOf = (files) => [...new Set(files.map((file) => file.split("/")[0]))];

/** The plugins a change touches: `isPlugin` says whether a top-level directory is one. */
export const pluginsIn = (files, isPlugin) => topsOf(files).filter(isPlugin);

/** Whether what is everyone's changed: the scripts and the kit, which the root checks are about. */
export const sharedTouched = (files) => topsOf(files).some((top) => top === "scripts" || top === "ui-kit");

// ---- what is run --------------------------------------------------------------------------------

/** The checks of the repository itself, what CI's first job runs. `root` is the tree to run them in. */
export function rootChecks(root) {
  const tests = readdirSync(join(root, "scripts")).filter((file) => file.endsWith(".test.mjs")).sort().map((file) => join("scripts", file));
  return [
    ["node", ["scripts/check-metadata.mjs"]],
    ["node", ["scripts/sync-ui-kit.mjs", "--check"]],
    ["node", ["scripts/check-ui-rules.mjs"]],
    ["node", ["--test", ...tests]],
  ];
}

/** What CI runs in a plugin, in its order. */
export const PLUGIN_CHECKS = [
  ["npm", ["run", "typecheck"]],
  ["npm", ["test"]],
];

const NONE = /^0+$/;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * What a command said, and how it came out, once it has ended. Its output is kept, not shown:
 * shown when it failed, whole. Both streams are kept as they came, in the order they came in.
 */
export function runCommand(command, args, cwd) {
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_UPDATE_NOTIFIER: "1" },
    });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => (out += chunk));
    }
    // Closed comes last, after the output and after an error too — a command that is not there
    // to run is closed with no exit code, which is a failure with only the error to read.
    child.on("error", (error) => (out += error.message));
    child.on("close", (code) => done({ code: code ?? 1, out, seconds: Math.round((Date.now() - started) / 1000) }));
  });
}

/** What git says; throws with what it said when it refuses. */
export function git(cwd, args) {
  const done = spawnSync("git", ["-c", "core.quotepath=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
  if (done.status !== 0) throw new Error(`git ${args.join(" ")}：${(done.stderr ?? "").trim().slice(0, 200)}`);
  return done.stdout;
}

// ---- pre-commit ---------------------------------------------------------------------------------

/** What is wrong with what is staged, or nothing. `read` answers what git says, run at the root of the checkout. */
export function stagedProblems(root, { read = (args) => git(root, args) } = {}) {
  // NUL apart and unquoted: a name with spaces or Chinese characters in it stays what it is.
  const staged = read(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]).split("\0").filter(Boolean);
  const problems = [];
  for (const file of staged.filter((file) => LOCK_FILE.test(file))) {
    const mirrors = mirrorsIn(read(["show", `:${file}`]));
    if (mirrors.length) problems.push(`${file} 里有国内镜像地址（${mirrors.join("、")}）。请用 npm 官方源重新生成：npm install --registry=https://registry.npmjs.org`);
  }
  for (const { file, text } of markersIn(read(["diff", "--cached", "--no-color", "-U0", "--diff-filter=ACMR"]))) {
    problems.push(`${file} 里还有合并冲突标记：${text}`);
  }
  return problems;
}

// ---- pre-push -----------------------------------------------------------------------------------

/** Where a push starts: at what the remote has, or — for a ref the remote does not have, or a copy of it that was replaced elsewhere — at what it has in common with the remote's main. */
function baseOf(read, { commit, had }) {
  if (!NONE.test(had) && exists(read, had)) return had;
  for (const ref of ["origin/HEAD", "origin/main", "origin/master"]) {
    const at = there(read, ["rev-parse", "--verify", "--quiet", ref]);
    if (at) return read(["merge-base", commit, ref]).trim() || EMPTY_TREE;
  }
  // Nothing known of the remote: everything the commit holds is what the push brings.
  return EMPTY_TREE;
}

/** What git says when it can, and null when it refuses. */
function there(read, args) {
  try {
    return read(args);
  } catch {
    return null;
  }
}

const exists = (read, commit) => there(read, ["cat-file", "-e", `${commit}^{commit}`]) !== null;

/** Whether a top-level directory is a plugin as of a commit: it has a plugin manifest there. Looked at in that commit, which the working tree may not be. */
const pluginAsOf = (read, commit) => (name) => there(read, ["cat-file", "-e", `${commit}:${name}/paseo-plugin.json`]) !== null;

/**
 * What the push brings, a plan for each commit it pushes: the files, the plugins among them, and
 * whether the repository's own checks are due — they are when a plugin changed, or what is everyone's.
 */
export function pushPlans(text, { read, isPlugin }) {
  const filesOf = new Map();
  for (const push of pushesIn(text)) {
    if (!filesOf.has(push.commit)) filesOf.set(push.commit, new Set());
    const files = read(["diff", "--name-only", "-z", baseOf(read, push), push.commit]).split("\0").filter(Boolean);
    for (const file of files) filesOf.get(push.commit).add(file);
  }
  return [...filesOf].map(([commit, held]) => {
    const files = [...held];
    const plugins = pluginsIn(files, isPlugin ?? pluginAsOf(read, commit));
    return { commit, files, plugins, shared: plugins.length > 0 || sharedTouched(files) };
  });
}

const last = (out, lines = 40) => out.trim().split("\n").slice(-lines).join("\n");

/**
 * Runs the plans, and says at the end how they came out. A plan is run in the working tree when
 * that is exactly the commit being pushed, clean, with the dependencies of every plugin it names;
 * otherwise on a copy of the commit, made outside the checkout and thrown away after. So what is
 * checked is never something else than what is pushed, and nothing is skipped for want of a
 * dependency. The root checks go first; the plugins are then checked at once, as many as there
 * are cores for, each one in CI's order — so how long it takes is the longest plugin's. Answers
 * how many checks failed, once they all have ended.
 *
 * The lines as it goes are `log`'s. What a tool that ran git reads when the push did not go — it
 * keeps stderr, a few lines of it — is `warn`'s: that checks are being run, and the verdict.
 */
export async function prePush(root, text, { read = (args) => git(root, args), isPlugin, run = runCommand, copy = exportCommit, install = npmCi, remove = (dir) => rmSync(dir, { recursive: true, force: true }), atOnce = availableParallelism, log = console.log, warn = console.error } = {}) {
  const plans = pushPlans(text, { read, isPlugin }).filter((plan) => plan.shared);
  if (!plans.length) {
    log("这次推送没碰插件，也没碰仓库自己的文件：不用跑什么。");
    return 0;
  }
  warn("pre-push：推送前先在本机把检查跑一遍（和 CI 同一套），通常要一两分钟，不是在连网，请等它跑完。");
  const head = read(["rev-parse", "HEAD"]).trim();
  const clean = read(["status", "--porcelain"]).trim() === "";
  /** The checks that did not pass, each as its line named it. */
  const failedChecks = [];
  let failed = 0;
  for (const plan of plans) {
    const installed = plan.plugins.every((plugin) => existsSync(join(root, plugin, "node_modules")));
    const inPlace = clean && plan.commit === head && installed;
    const where = inPlace ? root : copy(plan.commit);
    // The plugins whose dependencies are there to check: all of them in the working tree; on a copy, those whose install went through.
    const checked = [...plan.plugins];
    try {
      if (!inPlace) {
        const why = [clean ? "" : "工作树里有没提交的改动", plan.commit === head ? "" : "工作树不是这个提交", installed ? "" : "有的插件还没装依赖"].filter(Boolean).join("，");
        log(`  要推送的提交（${plan.commit.slice(0, 7)}）导出一份到临时目录来查：${why}`);
        for (const plugin of plan.plugins) {
          if (await install(join(where, plugin))) continue;
          checked.splice(checked.indexOf(plugin), 1);
          failed += 1;
          failedChecks.push(`${plugin}：npm ci`);
          log(`  ✗ ${plugin}：npm ci 没通过，依赖装不上，这个插件的检查没有做`);
        }
      }
      log(plan.plugins.length ? `  改到的插件：${plan.plugins.join("、")}；先跑根目录的检查，再各插件同时跑` : "  没碰插件，只跑根目录的检查");
      for (const check of rootChecks(where)) failed += await one(check, where, "", run, log, failedChecks);
      // As many plugins at once as there are cores for; each one's checks one after the other, as CI runs them.
      const queue = [...checked];
      await Promise.all(
        Array.from({ length: Math.min(queue.length, Math.max(1, atOnce())) }, async () => {
          for (let plugin; (plugin = queue.shift()) !== undefined; ) {
            for (const check of PLUGIN_CHECKS) failed += await one(check, join(where, plugin), plugin, run, log, failedChecks);
          }
        }),
      );
    } finally {
      if (!inPlace) remove(where);
    }
  }
  if (failed) warn(heldBack(failedChecks, text));
  else log("pre-push：检查都过了，接着推送。");
  return failed;
}

/** Runs one check and says how it came out; answers 1 when it failed, and names it in `failed` then. */
async function one([command, args], cwd, plugin, run, log, failed) {
  const label = `${plugin ? `${plugin}：` : "根目录："}${[command, ...args].join(" ")}`;
  const done = await run(command, args, cwd);
  if (done.code === 0) {
    log(`  ✓ ${label}${done.seconds ? `（${done.seconds} 秒）` : ""}`);
    return 0;
  }
  log(`  ✗ ${label} 没通过（退出码 ${done.code}）：\n${last(done.out)}`);
  failed.push(label);
  return 1;
}

/**
 * What is said on stderr at the end when checks failed, from the top: that it is the check on
 * this machine that holds the push back — not the remote, not the network — and which checks
 * those are. A tool that ran git shows the first few lines, so they are the ones that matter;
 * what follows is the ways on: fix and push again, skip the checks for this one push, or run
 * them again without pushing.
 */
function heldBack(failedChecks, text) {
  const push = pushesIn(text)[0];
  return [
    "pre-push：推送被本机的推送前检查拦下了，还没有推到远端，不是网络问题。没通过的检查：",
    ...failedChecks.map((label) => `  - ${label}`),
    "改好以后再推就行；在终端里 git push 能看到每项检查的完整输出。",
    "确实要跳过检查、就推这一次（CI 跑的是同一套检查，推上去也会红）：SKIP_GIT_HOOKS=1 git push …",
    `只想重跑检查、不推送：echo "${push.local} ${push.commit} ${push.remote} ${push.had}" | node scripts/hooks.mjs pre-push`,
  ].join("\n");
}

/** A copy of what a commit holds, outside the checkout. */
function exportCommit(commit) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-hooks-"));
  const archive = spawnSync("git", ["archive", commit], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1024 * 1024 * 1024 });
  const untar = spawnSync("tar", ["-x", "-C", dir], { input: archive.stdout, stdio: ["pipe", "pipe", "pipe"] });
  if (archive.status !== 0 || untar.status !== 0) throw new Error(`导不出 ${commit.slice(0, 7)}：${String(archive.stderr ?? "")}${String(untar.stderr ?? "")}`.slice(0, 200));
  return dir;
}

/** Installs a plugin's locked dependencies where it has any; answers whether that went. */
async function npmCi(directory) {
  if (!existsSync(join(directory, "package-lock.json"))) return true;
  const done = await runCommand("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], directory);
  if (done.code !== 0) console.log(last(done.out));
  return done.code === 0;
}

// ---- the entry ----------------------------------------------------------------------------------

/** Says which Node runs the checks when it is not the one the repository pins: the result may then differ from CI's. */
function nodeNotice(root) {
  if (!existsSync(join(root, ".node-version"))) return;
  const pinned = readFileSync(join(root, ".node-version"), "utf8").trim();
  if (process.versions.node.split(".")[0] !== pinned.split(".")[0]) {
    console.log(`（提醒：现在用的 Node 是 ${process.versions.node}，这个仓库固定用 ${pinned}（见 .node-version）：检查结果可能和 CI 不一样，建议切到 ${pinned} 再跑。）`);
  }
}

/** Reads the hook's stdin to the end. */
const allOf = (stream) =>
  new Promise((done) => {
    let all = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => (all += chunk));
    stream.on("end", () => done(all));
    stream.on("error", () => done(all));
  });

export async function main(argv, { stdin = process.stdin } = {}) {
  const [hook] = argv;
  if (!["pre-commit", "pre-push"].includes(hook)) throw new Error("用法：node scripts/hooks.mjs pre-commit | pre-push（由 .githooks/ 里的钩子调用）");
  if (process.env.SKIP_GIT_HOOKS === "1") {
    console.log(`（SKIP_GIT_HOOKS=1：没有做 ${hook} 的检查。CI 跑的是同一套检查。）`);
    return 0;
  }
  const root = git(".", ["rev-parse", "--show-toplevel"]).trim();
  nodeNotice(root);
  if (hook === "pre-commit") {
    const problems = stagedProblems(root);
    for (const problem of problems) console.log(`✗ ${problem}`);
    if (problems.length) console.log(`pre-commit：提交被本机的提交前检查拦下了，没有提交成。确实要这样提交：SKIP_GIT_HOOKS=1 git commit …`);
    return problems.length ? 1 : 0;
  }
  if (stdin.isTTY) {
    throw new Error("pre-push 由 git 推送时调用。想先自己试一遍：\n  echo \"refs/heads/main $(git rev-parse HEAD) refs/heads/main $(git rev-parse origin/main)\" | node scripts/hooks.mjs pre-push");
  }
  return prePush(root, await allOf(stdin));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exitCode = 1;
  }
}
