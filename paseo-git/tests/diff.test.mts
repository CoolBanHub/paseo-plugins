import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUnifiedDiff } from "../client/diff.ts";

test("parseUnifiedDiff 空补丁一行都没有：未跟踪文件的差异要说没有文本差异，不是一条空行", () => {
  // git 对未跟踪文件什么都不输出；服务端给的是空串。
  assert.deepEqual(parseUnifiedDiff(""), []);
});

test("parseUnifiedDiff git 输出末尾的换行不多出一行", () => {
  const patch = ["--- a/f.ts", "+++ b/f.ts", "@@ -1 +1 @@", "-old", "+new", ""].join("\n");
  assert.deepEqual(parseUnifiedDiff(patch), [
    { kind: "hunk", text: "@@ -1 +1 @@" },
    { kind: "del", text: "old", oldLine: 1 },
    { kind: "add", text: "new", newLine: 1 },
  ]);
});

test("parseUnifiedDiff 第一个 hunk 之前的文件说明都不是内容", () => {
  // 已暂存的新增文件。
  const added = ["diff --git a/coupons.ts b/coupons.ts", "new file mode 100644", "index 0000000..587be6b", "--- /dev/null", "+++ b/coupons.ts", "@@ -0,0 +1,1 @@", "+export const coupons = 1;", ""].join("\n");
  assert.deepEqual(parseUnifiedDiff(added), [
    { kind: "hunk", text: "@@ -0,0 +1,1 @@" },
    { kind: "add", text: "export const coupons = 1;", newLine: 1 },
  ]);

  // 删除的文件。
  const removed = ["diff --git a/f.ts b/f.ts", "deleted file mode 100644", "index 587be6b..0000000", "--- a/f.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-export const a = 1;", ""].join("\n");
  assert.deepEqual(parseUnifiedDiff(removed), [
    { kind: "hunk", text: "@@ -1 +0,0 @@" },
    { kind: "del", text: "export const a = 1;", oldLine: 1 },
  ]);

  // 只改了权限位：没有 hunk，也就没有行。
  assert.deepEqual(parseUnifiedDiff(["old mode 100644", "new mode 100755", "diff --git a/sh b/sh", ""].join("\n")), []);

  // 去掉 --format= 的提交头之后，git show 留下的那个空行。
  assert.deepEqual(parseUnifiedDiff(["", "@@ -1 +1 @@", " a", "+b", ""].join("\n")), [
    { kind: "hunk", text: "@@ -1 +1 @@" },
    { kind: "context", text: "a", oldLine: 1, newLine: 1 },
    { kind: "add", text: "b", newLine: 2 },
  ]);
});

test("parseUnifiedDiff hunk 里长得像文件说明的行照内容算", () => {
  // 一行正文以「-- 」开头，删掉它写作「--- …」；以「++ 」开头，加上它写作「+++ …」。在 hunk 里它们是增删行。
  const patch = ["--- a/f.sql", "+++ b/f.sql", "@@ -1,3 +1,2 @@", " select 1", "--- comment", "+++ note", "- plain", ""].join("\n");
  assert.deepEqual(parseUnifiedDiff(patch), [
    { kind: "hunk", text: "@@ -1,3 +1,2 @@" },
    { kind: "context", text: "select 1", oldLine: 1, newLine: 1 },
    { kind: "del", text: "-- comment", oldLine: 2 },
    { kind: "add", text: "++ note", newLine: 2 },
    { kind: "del", text: " plain", oldLine: 3 },
  ]);
});

test("parseUnifiedDiff 按行号递增，空行与文件末尾没有换行的提示不算", () => {
  const patch = [
    "diff --git a/f b/f",
    "index 0000000..e69de29",
    "--- /dev/null",
    "+++ b/f",
    "@@ -0,0 +1,3 @@ export function Header() {",
    "+one",
    "+",
    "+three",
    "\\ No newline at end of file",
    "",
  ].join("\n");
  assert.deepEqual(parseUnifiedDiff(patch), [
    { kind: "hunk", text: "@@ -0,0 +1,3 @@ export function Header() {" },
    { kind: "add", text: "one", newLine: 1 },
    { kind: "add", text: "", newLine: 2 },
    { kind: "add", text: "three", newLine: 3 },
  ]);
});
