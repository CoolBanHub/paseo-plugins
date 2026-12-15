import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { resolveDevecoCommand, resolveDevecoLaunch } from "../server/deveco-command.ts";

function tempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "deveco-command-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(path: string, content: string, mode = 0o755): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

test("DEVECO_BIN wins over PATH and returns the acp command", (t) => {
  const dir = tempDir(t);
  const custom = write(join(dir, "custom", "deveco"), "#!/bin/sh\nexit 0\n");
  const fromPath = write(join(dir, "bin", "deveco"), "#!/bin/sh\nexit 0\n");
  const home = join(dir, "home");

  const launch = resolveDevecoLaunch({
    env: { DEVECO_BIN: custom, PATH: join(dir, "bin") },
    platform: "linux",
    arch: "x64",
    home,
    execPath: "",
  });
  assert.equal(launch?.command, realpathSync(custom));
  assert.deepEqual(launch?.args, []);
  assert.notEqual(launch?.command, realpathSync(fromPath));

  assert.deepEqual(resolveDevecoCommand({
    env: { DEVECO_BIN: custom, PATH: join(dir, "bin") },
    platform: "linux",
    arch: "x64",
    home,
    execPath: "",
  }), [realpathSync(custom), "acp"]);
});

test("an npm Node wrapper resolves to the platform binary beside it", (t) => {
  const dir = tempDir(t);
  const packageRoot = join(dir, "lib", "node_modules", "@deveco", "deveco-code");
  const wrapper = write(
    join(packageRoot, "bin", "deveco"),
    "#!/usr/bin/env node\nconsole.log('wrapper');\n",
  );
  const binary = write(
    join(
      packageRoot,
      "node_modules",
      "@deveco",
      "deveco-code-darwin-arm64",
      "bin",
      "deveco",
    ),
    "\u007fELF platform binary\n",
  );

  const launch = resolveDevecoLaunch({
    env: { DEVECO_BIN: wrapper },
    platform: "darwin",
    arch: "arm64",
    home: join(dir, "home"),
    execPath: "",
  });
  assert.equal(launch?.command, realpathSync(binary));
  assert.deepEqual(launch?.args, []);
});

test("a Windows npm shim resolves to the platform executable beside it", (t) => {
  const dir = tempDir(t);
  const npmRoot = join(dir, "AppData", "Roaming", "npm");
  const shim = write(join(npmRoot, "deveco.cmd"), "@echo off\r\nnode deveco.js %*\r\n");
  const binary = write(
    join(
      npmRoot,
      "node_modules",
      "@deveco",
      "deveco-code",
      "node_modules",
      "@deveco",
      "deveco-code-windows-x64",
      "bin",
      "deveco.exe",
    ),
    "MZ platform binary\n",
  );

  const launch = resolveDevecoLaunch({
    env: { DEVECO_BIN: shim },
    platform: "win32",
    arch: "x64",
    home: join(dir, "home"),
    execPath: "",
  });
  assert.equal(launch?.command, realpathSync(binary));
  assert.deepEqual(launch?.args, []);
});

test("a Node wrapper without a platform binary runs through a real node", (t) => {
  const dir = tempDir(t);
  const wrapper = write(
    join(dir, "pkg", "bin", "deveco"),
    "#!/usr/bin/env node\nconsole.log('wrapper');\n",
  );
  const node = write(join(dir, "node"), "#!/bin/sh\nexit 0\n");

  const launch = resolveDevecoLaunch({
    env: { DEVECO_BIN: wrapper, DEVECO_NODE_PATH: node },
    platform: "darwin",
    arch: "arm64",
    home: join(dir, "home"),
    execPath: "",
  });
  assert.equal(launch?.command, node);
  assert.deepEqual(launch?.args, [realpathSync(wrapper)]);
  assert.deepEqual(
    resolveDevecoCommand({
      env: { DEVECO_BIN: wrapper, DEVECO_NODE_PATH: node },
      platform: "darwin",
      arch: "arm64",
      home: join(dir, "home"),
      execPath: "",
    }),
    [node, realpathSync(wrapper), "acp"],
  );
});

test("falls back to the newest nvm-managed deveco when PATH has none", (t) => {
  const dir = tempDir(t);
  const home = join(dir, "home");
  const older = write(join(home, ".nvm", "versions", "node", "v22.19.0", "bin", "deveco"), "#!/bin/sh\n");
  const newer = write(join(home, ".nvm", "versions", "node", "v24.1.0", "bin", "deveco"), "#!/bin/sh\n");

  const launch = resolveDevecoLaunch({
    env: { PATH: "" },
    platform: "linux",
    arch: "x64",
    home,
    execPath: "",
  });
  assert.equal(launch?.command, realpathSync(newer));
  assert.notEqual(launch?.command, realpathSync(older));
});

test("missing CLI resolves to undefined", (t) => {
  const dir = tempDir(t);
  assert.equal(resolveDevecoCommand({
    env: { PATH: join(dir, "empty") },
    platform: "linux",
    arch: "x64",
    home: join(dir, "home"),
    execPath: "",
  }), undefined);
});
