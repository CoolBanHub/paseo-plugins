import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Each plugin is an independent package that Paseo loads straight from its
// directory, so plugins cannot import one shared module. The kit's source
// lives in ui-kit/ and is copied verbatim into <plugin>/client/kit/; this
// script keeps every copy identical to it.

const source = "ui-kit";
const target = "client/kit";

const isKitFile = (name) => /\.tsx?$/.test(name);

/** The kit's own source files, by name. */
function kitFiles(root) {
  return readdirSync(join(root, source)).filter(isKitFile).sort();
}

/** The files a plugin's copy holds, or an empty list before it has one. */
function copyFiles(root, directory) {
  const copy = join(root, directory, target);
  return existsSync(copy) ? readdirSync(copy).filter(isKitFile).sort() : [];
}

/**
 * The plugins this run covers: the ones named, or by default every plugin
 * that already carries a copy of the kit.
 */
function adopters(root, named = []) {
  const plugins = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("paseo-"))
    .map((entry) => entry.name)
    .sort();
  for (const name of named) assert.ok(plugins.includes(name), `没有插件目录 ${name}`);
  const wanted = named.length ? [...new Set(named)].sort() : plugins;
  return wanted.filter((directory) => named.includes(directory) || copyFiles(root, directory).length);
}

/** What differs between ui-kit/ and a plugin's client/kit/. */
export function kitDifferences(root, directory) {
  const expected = kitFiles(root);
  const actual = copyFiles(root, directory);
  const problems = [];
  for (const name of expected) {
    const path = join(root, directory, target, name);
    if (!actual.includes(name)) {
      problems.push(`${directory}/${target}/${name} 缺失`);
    } else if (readFileSync(path, "utf8") !== readFileSync(join(root, source, name), "utf8")) {
      problems.push(`${directory}/${target}/${name} 与 ${source}/ 不一致`);
    }
  }
  for (const name of actual) {
    if (!expected.includes(name)) problems.push(`${directory}/${target}/${name} 在 ${source}/ 里已不存在`);
  }
  return problems;
}

/**
 * Compares every covered plugin's copy against ui-kit/, or with `write`
 * refreshes it first. `plugins` names directories to bring in; from then on
 * they are covered by every run.
 */
export function syncUiKit(root, { write = false, plugins = [] } = {}) {
  const names = kitFiles(root);
  assert.ok(names.length, `${source}/ 里没有组件库源文件`);
  const adopted = adopters(root, plugins);
  if (write) {
    for (const directory of adopted) {
      const copy = join(root, directory, target);
      mkdirSync(copy, { recursive: true });
      for (const name of copyFiles(root, directory)) {
        if (!names.includes(name)) rmSync(join(copy, name));
      }
      for (const name of names) cpSync(join(root, source, name), join(copy, name));
    }
  }
  return { adopted, problems: adopted.flatMap((directory) => kitDifferences(root, directory)) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const flags = args.filter((arg) => arg.startsWith("--"));
    const plugins = args.filter((arg) => !arg.startsWith("--"));
    assert.ok(flags.every((arg) => arg === "--write" || arg === "--check") && flags.length <= 1, "用法：node scripts/sync-ui-kit.mjs [--write|--check] [插件目录…]");
    assert.ok(!plugins.length || flags.includes("--write"), "指定插件目录时需要 --write：表示让这些插件接入组件库");
    const root = fileURLToPath(new URL("../", import.meta.url));
    const { adopted, problems } = syncUiKit(root, { write: flags.includes("--write"), plugins });
    if (problems.length) {
      for (const problem of problems) console.error(`✗ ${problem}`);
      console.error("请运行 node scripts/sync-ui-kit.mjs --write 重新同步");
      process.exitCode = 1;
    } else {
      console.log(`组件库同步检查通过（${adopted.length} 个插件${adopted.length ? "：" + adopted.join("、") : ""}）。`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
