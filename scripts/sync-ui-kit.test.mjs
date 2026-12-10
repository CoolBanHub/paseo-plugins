import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { syncUiKit } from "./sync-ui-kit.mjs";

function write(root, path, text = "") {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "paseo-ui-kit-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, "ui-kit/tokens.ts", "export const a = 1;\n");
  write(root, "ui-kit/index.tsx", "export const b = 2;\n");
  write(root, "ui-kit/README.md", "# 规范\n");
  write(root, "paseo-alpha/client/Screen.tsx");
  write(root, "paseo-beta/client/Screen.tsx");
  return root;
}

const copy = (root, plugin) => `${plugin}/client/kit`;

test("还没有插件接入时通过，写入也不建目录", (t) => {
  const root = fixture(t);
  assert.deepEqual(syncUiKit(root), { adopted: [], problems: [] });
  assert.deepEqual(syncUiKit(root, { write: true }), { adopted: [], problems: [] });
  assert.ok(!existsSync(join(root, copy(root, "paseo-alpha"))));
});

test("指定插件后原样拷贝，说明文档不进插件", (t) => {
  const root = fixture(t);
  assert.deepEqual(syncUiKit(root, { write: true, plugins: ["paseo-alpha"] }), { adopted: ["paseo-alpha"], problems: [] });
  assert.deepEqual(readdirSync(join(root, copy(root, "paseo-alpha"))).sort(), ["index.tsx", "tokens.ts"]);
  assert.equal(readFileSync(join(root, copy(root, "paseo-alpha"), "tokens.ts"), "utf8"), "export const a = 1;\n");
  assert.ok(!existsSync(join(root, copy(root, "paseo-beta"))));
});

test("源改动后检查报不一致，写入后恢复", (t) => {
  const root = fixture(t);
  syncUiKit(root, { write: true, plugins: ["paseo-alpha"] });
  write(root, "ui-kit/tokens.ts", "export const a = 2;\n");
  const { adopted, problems } = syncUiKit(root);
  assert.deepEqual(adopted, ["paseo-alpha"]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /paseo-alpha\/client\/kit\/tokens\.ts 与 ui-kit\/ 不一致/);
  assert.deepEqual(syncUiKit(root, { write: true }), { adopted: ["paseo-alpha"], problems: [] });
  assert.equal(readFileSync(join(root, copy(root, "paseo-alpha"), "tokens.ts"), "utf8"), "export const a = 2;\n");
});

test("源里删除的文件在副本里被报出，并在写入时清掉", (t) => {
  const root = fixture(t);
  syncUiKit(root, { write: true, plugins: ["paseo-alpha"] });
  unlinkSync(join(root, "ui-kit/index.tsx"));
  assert.match(syncUiKit(root).problems.join("\n"), /client\/kit\/index\.tsx 在 ui-kit\/ 里已不存在/);
  syncUiKit(root, { write: true });
  assert.deepEqual(readdirSync(join(root, copy(root, "paseo-alpha"))), ["tokens.ts"]);
});

test("副本被手改会被发现", (t) => {
  const root = fixture(t);
  syncUiKit(root, { write: true, plugins: ["paseo-alpha"] });
  write(root, `${copy(root, "paseo-alpha")}/tokens.ts`, "export const a = 3;\n");
  assert.match(syncUiKit(root).problems.join("\n"), /tokens\.ts 与 ui-kit\/ 不一致/);
});

test("指定不存在的插件目录报错", (t) => {
  const root = fixture(t);
  assert.throws(() => syncUiKit(root, { write: true, plugins: ["paseo-nope"] }), /没有插件目录 paseo-nope/);
});
