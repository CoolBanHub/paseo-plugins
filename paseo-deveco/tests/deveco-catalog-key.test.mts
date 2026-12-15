import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { devecoCatalogCacheKey } from "../server/catalog-key.ts";

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

test("catalog key changes with the CLI, configs, workspace and plugin sources", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deveco-catalog-key-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const home = join(dir, "home");
  const env = {
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
  };
  const pluginRoot = join(dir, "plugin");
  write(join(pluginRoot, "package.json"), '{"name":"deveco"}');
  write(join(pluginRoot, "index.server.ts"), "export default function contribute() {}\n");
  write(join(pluginRoot, "server", "provider.ts"), "export const value = 1;\n");

  const cwd = join(dir, "project");
  write(join(cwd, "deveco.jsonc"), '{ "provider": {} }');
  const binary = join(dir, "bin", "deveco");
  write(binary, "platform binary v1");

  const options = {
    scope: "workspace" as const,
    cwd,
    launch: { command: binary, args: ["acp"], env: {} },
  };
  const key = () => devecoCatalogCacheKey(options, pluginRoot, home, env);

  const original = key();
  assert.equal(key(), original);

  write(join(cwd, "deveco.jsonc"), '{ "provider": { "x": {} } }');
  const projectChanged = key();
  assert.notEqual(projectChanged, original);

  write(join(env.XDG_CONFIG_HOME, "deveco", "deveco.jsonc"), '{ "provider": {} }');
  const userConfigChanged = key();
  assert.notEqual(userConfigChanged, projectChanged);

  write(binary, "platform binary v2 - new build");
  const binaryChanged = key();
  assert.notEqual(binaryChanged, userConfigChanged);

  write(join(pluginRoot, "server", "provider.ts"), "export const value = 2;\n");
  const sourceChanged = key();
  assert.notEqual(sourceChanged, binaryChanged);

  const globalOptions = { scope: "global" as const, launch: options.launch };
  assert.notEqual(
    devecoCatalogCacheKey(globalOptions, pluginRoot, home, env),
    sourceChanged,
  );
});
