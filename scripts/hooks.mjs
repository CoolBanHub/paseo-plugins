import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// What runs before a commit is made, so that what CI would refuse is caught before it gets there:
//
//   pre-commit   (a second)   conflict markers this commit adds to a file
//                             a lock file that points at a mirror instead of the npm registry
//
// Nothing runs before a push. The checks CI makes — each plugin's npm run typecheck and npm test,
// and the root checks — are run by whoever wrote the code before pushing (AGENTS.md says so), and
// by CI after. They used to run here too, and a push that touched many plugins waited a minute or
// two for them.
//
// The hook in .githooks/ only hands over to this file:
//
//   git config core.hooksPath .githooks      once per repository: its worktrees share the setting,
//                                             and each runs the copy it has checked out
//   SKIP_GIT_HOOKS=1 git commit …            to leave the hook out, knowingly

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

// ---- what is run --------------------------------------------------------------------------------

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

// ---- the entry ----------------------------------------------------------------------------------

export async function main(argv) {
  const [hook] = argv;
  if (hook !== "pre-commit") throw new Error("用法：node scripts/hooks.mjs pre-commit（由 .githooks/ 里的钩子调用）");
  if (process.env.SKIP_GIT_HOOKS === "1") {
    console.log("（SKIP_GIT_HOOKS=1：没有做 pre-commit 的检查）");
    return 0;
  }
  const root = git(".", ["rev-parse", "--show-toplevel"]).trim();
  const problems = stagedProblems(root);
  for (const problem of problems) console.log(`✗ ${problem}`);
  if (problems.length) console.log("pre-commit：提交被本机的提交前检查拦下了，没有提交成。确实要这样提交：SKIP_GIT_HOOKS=1 git commit …");
  return problems.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exitCode = 1;
  }
}
