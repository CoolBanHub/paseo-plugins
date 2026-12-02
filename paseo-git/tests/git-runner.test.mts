import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_GIT_ENV, buildGitEnv, runGit } from "../server/git-runner.ts";
import { withFixtureRepo } from "./fixture.mts";

test("buildGitEnv 默认注入非交互编辑器并允许 extraEnv 覆盖", () => {
  const env = buildGitEnv({
    PATH: "/usr/bin",
    GIT_EDITOR: "vim",
    GIT_SEQUENCE_EDITOR: "code --wait",
  });
  assert.equal(env.LC_ALL, "C");
  assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
  assert.equal(env.GIT_EDITOR, "true");
  assert.equal(env.GIT_SEQUENCE_EDITOR, "true");
  assert.equal(env.PATH, "/usr/bin");

  const overridden = buildGitEnv(
    { PATH: "/usr/bin" },
    { GIT_EDITOR: "custom-editor", GIT_SEQUENCE_EDITOR: "custom-seq" },
  );
  assert.equal(overridden.GIT_EDITOR, "custom-editor");
  assert.equal(overridden.GIT_SEQUENCE_EDITOR, "custom-seq");
  assert.equal(DEFAULT_GIT_ENV.GIT_EDITOR, "true");
  assert.equal(DEFAULT_GIT_ENV.GIT_SEQUENCE_EDITOR, "true");
});

test("runGit 真实进程生效 GIT_EDITOR=true 且 extraEnv 可覆盖", async () => {
  await withFixtureRepo(async (repo) => {
    const editor = (await runGit(["var", "GIT_EDITOR"], repo.root)).trim();
    assert.equal(editor, "true");
    const custom = (await runGit(["var", "GIT_EDITOR"], repo.root, 15_000, { GIT_EDITOR: "cat" })).trim();
    assert.equal(custom, "cat");
  });
});
