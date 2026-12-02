import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { collectAuthors, committerDiffers, identityKey } from "../client/identity.ts";
import { gitLog } from "../server/git-ops.ts";
import type { CommitSummary } from "../shared/types.ts";
import { git, testRun, withFixtureRepo } from "./fixture.mts";

const execFileAsync = promisify(execFile);

let seq = 0;

/** A commit summary carrying only what the identity helpers look at. */
function summary(author: [string, string], committer: [string, string] = author): CommitSummary {
  seq += 1;
  return {
    hash: `hash-${seq}`,
    shortHash: `h${seq}`,
    parents: [],
    authorName: author[0],
    authorEmail: author[1],
    authorDate: "2026-01-01T10:00:00+08:00",
    committerName: committer[0],
    committerEmail: committer[1],
    committerDate: "2026-01-01T10:00:00+08:00",
    refs: [],
    subject: `提交 ${seq}`,
    body: "",
  };
}

/**
 * Empty commit under an explicit author/committer identity. The identity is
 * passed as env so it wins over whatever the runner or the host git config
 * says; --only keeps the fixture's staged changes out of the commit.
 */
async function commitAs(
  root: string,
  author: [string, string],
  committer: [string, string],
  message: string,
): Promise<string> {
  await execFileAsync("git", ["commit", "--only", "--allow-empty", "-m", message], {
    cwd: root,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: author[0],
      GIT_AUTHOR_EMAIL: author[1],
      GIT_COMMITTER_NAME: committer[0],
      GIT_COMMITTER_EMAIL: committer[1],
    },
  });
  return (await git(root, "rev-parse", "HEAD")).trim();
}

test("collectAuthors 把同名不同邮箱拆成两个身份并带上邮箱", () => {
  const authors = collectAuthors([
    summary(["eric", "eric@corp.com"]),
    summary(["eric", "eric@corp.com"]),
    summary(["李四", "li@example.com"]),
    summary(["eric", "eric@gmail.com"]),
  ]);
  // 提交多的在前；并列保持日志顺序
  assert.deepEqual(
    authors.map((author) => [author.key, author.label, author.count]),
    [
      ["eric <eric@corp.com>", "eric <eric@corp.com>", 2],
      ["李四 <li@example.com>", "李四", 1],
      ["eric <eric@gmail.com>", "eric <eric@gmail.com>", 1],
    ],
  );
});

test("collectAuthors 在名字不重复时保持裸名字", () => {
  const unique = collectAuthors([summary(["张三", "zhang@example.com"]), summary(["李四", "li@example.com"])]);
  assert.deepEqual(unique.map((author) => author.label), ["张三", "李四"]);

  // 同邮箱不同名字本身就能区分，不合并也不加后缀
  const sameEmail = collectAuthors([summary(["Eric Zhang", "eric@corp.com"]), summary(["eric", "eric@corp.com"])]);
  assert.deepEqual(
    sameEmail.map((author) => author.label),
    ["Eric Zhang", "eric"],
  );
});

test("committerDiffers 按名字和邮箱一起比较", () => {
  assert.equal(committerDiffers(summary(["eric", "eric@corp.com"])), false);
  assert.equal(committerDiffers(summary(["张三", "zhang@example.com"], ["李四", "li@example.com"])), true);
  assert.equal(committerDiffers(summary(["eric", "a@corp.com"], ["eric", "b@corp.com"])), true);
  assert.equal(committerDiffers(summary(["eric", "a@corp.com"], ["Eric", "a@corp.com"])), true);
  assert.equal(identityKey("eric", "eric@corp.com"), "eric <eric@corp.com>");
});

test("gitLog 带出真实仓库里的作者与提交者身份", async () => {
  await withFixtureRepo(async (repo) => {
    const corp = await commitAs(repo.root, ["eric", "eric@corp.com"], ["eric", "eric@corp.com"], "公司邮箱提交");
    const applied = await commitAs(
      repo.root,
      ["eric", "eric@gmail.com"],
      ["zcode-bot", "bot@example.com"],
      "个人邮箱提交，由工具代为提交",
    );

    const result = await gitLog(testRun, repo.root, "ALL", 100, 0);
    assert.equal(result.ok, true);

    // 同一个 eric 在日志里是两个身份；条数并列，保持日志顺序（最新在前）
    const eric = collectAuthors(result.commits).filter((author) => author.name === "eric");
    assert.deepEqual(
      eric.map((author) => author.label),
      ["eric <eric@gmail.com>", "eric <eric@corp.com>"],
    );

    // 作者筛选按身份键比较，只命中公司邮箱那一条
    const byIdentity = result.commits.filter(
      (commit) => identityKey(commit.authorName, commit.authorEmail) === "eric <eric@corp.com>",
    );
    assert.deepEqual(byIdentity.map((commit) => commit.hash), [corp]);

    const appliedCommit = result.commits.find((commit) => commit.hash === applied);
    assert.ok(appliedCommit);
    assert.equal(appliedCommit?.committerName, "zcode-bot");
    assert.equal(appliedCommit?.committerEmail, "bot@example.com");
    assert.equal(committerDiffers(appliedCommit), true, "工具代为提交的提交要带标记");
    assert.equal(committerDiffers(byIdentity[0]), false, "自己提交的不带标记");
  });
});
