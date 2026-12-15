import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { createDevecoProvider } from "../server/provider.ts";

test("provider registers the deveco ACP command and metadata", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deveco-provider-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, "deveco");
  writeFileSync(binary, "#!/bin/sh\nexit 0\n");
  chmodSync(binary, 0o755);

  const provider = createDevecoProvider({
    env: { DEVECO_BIN: binary, PATH: "" },
    platform: "linux",
    arch: "x64",
    home: join(dir, "home"),
    execPath: "",
  });
  assert.equal(provider.id, "deveco");
  assert.equal(provider.label, "DevEco Code");
  assert.equal(provider.icon, "deveco.svg");
  assert.deepEqual(provider.command, [realpathSync(binary), "acp"]);
  assert.equal(provider.docsUrl, "https://gitcode.com/openharmony-sig/deveco-code");
  assert.equal(provider.installation?.installUrl, "https://www.npmjs.com/package/@deveco/deveco-code");
});

test("status reports the resolution and missing CLI", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deveco-provider-status-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, "deveco");
  writeFileSync(binary, "#!/bin/sh\nexit 0\n");
  chmodSync(binary, 0o755);

  const provider = createDevecoProvider({
    env: { DEVECO_BIN: binary, PATH: "" },
    platform: "linux",
    arch: "x64",
    home: join(dir, "home"),
    execPath: "",
  });
  const available = await provider.status?.({
    launch: { command: binary, args: ["acp"], env: { DEVECO_HOME: "/opt/DevEco-Studio" } },
  });
  assert.equal(available?.available, true);
  assert.match(available?.diagnostic ?? "", /Command: /);
  assert.match(available?.diagnostic ?? "", /DEVECO_HOME: \/opt\/DevEco-Studio/);

  const missing = await provider.status?.({
    launch: { command: join(dir, "missing"), args: ["acp"], env: {} },
  });
  assert.equal(missing?.available, false);
  assert.match(missing?.diagnostic ?? "", /not found/);
});

test("the provider icon is a self-contained SVG", () => {
  const svg = readFileSync(new URL("../deveco.svg", import.meta.url), "utf8");
  assert.equal(findSvgIconProblem(svg), null);
});
