import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DISCOVERY_MAX_REPOS, repositoryName, scanRepositoryDirs } from "../server/repo-discovery.ts";
import { gitRepos, isNotARepository, type GitRun } from "../server/git-ops.ts";
import { git, testRun, withFixtureRepo } from "./fixture.mts";

/** A workspace folder laid out by the test, removed afterwards. */
async function withWorkspace(layout: (root: string) => Promise<void>, run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "paseo-git-discovery-"));
  try {
    await layout(root);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "--initial-branch=main");
}

const names = (root: string, dirs: readonly string[]) => dirs.map((dir) => repositoryName(root, dir));

test("scanRepositoryDirs 找到一层与两层内的仓库，按路径排序并以相对路径命名", async () => {
  await withWorkspace(
    async (root) => {
      await initRepo(join(root, "alpha"));
      await initRepo(join(root, "group", "beta"));
      await initRepo(join(root, "group", "gamma"));
      await mkdir(join(root, "notes"));
      await writeFile(join(root, "notes", "todo.txt"), "x\n", "utf8");
      await writeFile(join(root, "README.md"), "x\n", "utf8");
    },
    async (root) => {
      const scan = await scanRepositoryDirs(root);
      assert.deepEqual(names(root, scan.dirs), ["alpha", "group/beta", "group/gamma"]);
      assert.equal(scan.truncated, false);
      for (const dir of scan.dirs) assert.ok(dir.startsWith(root), "返回绝对路径");
    },
  );
});

test("scanRepositoryDirs 跳过隐藏目录与 node_modules，不深入已命中的仓库，也不扫第三层", async () => {
  await withWorkspace(
    async (root) => {
      await initRepo(join(root, ".cache", "repo"));
      await initRepo(join(root, "node_modules", "dep"));
      await initRepo(join(root, "outer"));
      await initRepo(join(root, "outer", "vendor", "inner"));
      await initRepo(join(root, "a", "b", "c"));
    },
    async (root) => {
      const scan = await scanRepositoryDirs(root);
      assert.deepEqual(names(root, scan.dirs), ["outer"]);
    },
  );
});

test("scanRepositoryDirs 把 worktree 的 .git 指针与指向仓库的符号链接算作候选", async () => {
  // Linked checkouts that live outside the workspace need a target that
  // outlives the workspace; it is cleaned up with the test.
  const outside = await mkdtemp(join(tmpdir(), "paseo-git-discovery-outside-"));
  try {
    await withWorkspace(
      async (root) => {
        await initRepo(join(root, "main-repo"));
        await git(join(root, "main-repo"), "commit", "--allow-empty", "-m", "init");
        await git(join(root, "main-repo"), "worktree", "add", "--quiet", join(root, "linked"));
        await initRepo(join(outside, "far"));
        await symlink(join(outside, "far"), join(root, "shortcut"));
      },
      async (root) => {
        const scan = await scanRepositoryDirs(root);
        assert.deepEqual(names(root, scan.dirs), ["linked", "main-repo", "shortcut"]);
      },
    );
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("scanRepositoryDirs 最多列出上限数量并标记 truncated", async () => {
  await withWorkspace(
    async (root) => {
      for (let i = 0; i < DISCOVERY_MAX_REPOS + 3; i += 1) {
        await mkdir(join(root, `repo-${String(i).padStart(3, "0")}`, ".git"), { recursive: true });
      }
    },
    async (root) => {
      const scan = await scanRepositoryDirs(root);
      assert.equal(scan.dirs.length, DISCOVERY_MAX_REPOS);
      assert.equal(scan.truncated, true);
      assert.equal(names(root, scan.dirs)[0], "repo-000", "截断前先排序，留下的是路径靠前的");
    },
  );
});

test("gitRepos：工作区自身在仓库内时没有可切换的仓库，嵌套仓库也不列出", async () => {
  await withFixtureRepo(async (repo) => {
    await initRepo(join(repo.root, "src", "nested"));
    const atRoot = await gitRepos(testRun, repo.root);
    assert.deepEqual(atRoot, { ok: true, error: null, repos: [], truncated: false });
    const inside = await gitRepos(testRun, join(repo.root, "src"));
    assert.deepEqual(inside.repos, []);
  });
});

test("gitRepos：普通目录下列出真实仓库，剔除残留的 .git 与失去主仓库的 worktree", async () => {
  await withWorkspace(
    async (root) => {
      await initRepo(join(root, "good"));
      await mkdir(join(root, "broken", ".git"), { recursive: true });
      await mkdir(join(root, "dangling"));
      await writeFile(join(root, "dangling", ".git"), "gitdir: ../nowhere/.git\n", "utf8");
      await initRepo(join(root, "gone"));
      await git(join(root, "gone"), "commit", "--allow-empty", "-m", "init");
      await git(join(root, "gone"), "worktree", "add", "--quiet", join(root, "orphan"));
      await rm(join(root, "gone"), { recursive: true, force: true });
      await mkdir(join(root, "plain"));
    },
    async (root) => {
      const result = await gitRepos(testRun, root);
      assert.equal(result.ok, true);
      assert.deepEqual(names(root, result.repos.map((repo) => repo.path)), ["good"]);
      assert.equal(result.truncated, false);
    },
  );
});

test("gitRepos：git 因所有权等原因拒绝操作的仓库仍然列出", async () => {
  await withWorkspace(
    async (root) => {
      await initRepo(join(root, "mine"));
      await initRepo(join(root, "theirs"));
    },
    async (root) => {
      const refused = join(root, "theirs");
      const run: GitRun = (args, cwd, timeoutMs) => {
        if (cwd === refused) {
          return Promise.reject(
            Object.assign(new Error("fatal: detected dubious ownership in repository"), {
              stderr: "fatal: detected dubious ownership in repository",
            }),
          );
        }
        return testRun(args, cwd, timeoutMs);
      };
      const result = await gitRepos(run, root);
      assert.deepEqual(names(root, result.repos.map((repo) => repo.path)), ["mine", "theirs"]);
    },
  );
});

test("gitRepos：git 不可用或目录无法进入时返回错误而不是扫描", async () => {
  const run: GitRun = () => Promise.reject(Object.assign(new Error("spawn git ENOENT")));
  const result = await gitRepos(run, tmpdir());
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /ENOENT/);
  assert.deepEqual(result.repos, []);
});

test("isNotARepository 区分「不是仓库」与「仓库被拒绝操作」", () => {
  assert.equal(isNotARepository(new Error("fatal: not a git repository (or any of the parent directories): .git")), true);
  assert.equal(isNotARepository(new Error("fatal: not a git repository: /x/y/.git")), true);
  assert.equal(isNotARepository(new Error("fatal: invalid gitfile format: /x/y/.git")), true);
  assert.equal(isNotARepository(new Error("fatal: detected dubious ownership in repository at '/x/y'")), false);
  assert.equal(isNotARepository("fatal: not a git repository"), true);
});
