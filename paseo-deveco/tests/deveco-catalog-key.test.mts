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

test("workspaces without project config share the global catalog key", (t) => {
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
  mkdirSync(cwd, { recursive: true });
  const binary = join(dir, "bin", "deveco");
  write(binary, "platform binary v1");
  const launch = { command: binary, args: ["acp"], env: {} };

  const globalKey = devecoCatalogCacheKey({ scope: "global", launch }, pluginRoot, home, env);
  const workspaceKey = devecoCatalogCacheKey(
    { scope: "workspace", cwd, launch },
    pluginRoot,
    home,
    env,
  );
  assert.equal(workspaceKey, globalKey);

  write(join(cwd, "deveco.jsonc"), '{ "provider": {} }');
  const projectKey = devecoCatalogCacheKey(
    { scope: "workspace", cwd, launch },
    pluginRoot,
    home,
    env,
  );
  assert.notEqual(projectKey, globalKey);

  write(join(cwd, "deveco.jsonc"), '{ "provider": { "x": {} } }');
  assert.notEqual(
    devecoCatalogCacheKey({ scope: "workspace", cwd, launch }, pluginRoot, home, env),
    projectKey,
  );
});

test("catalog key changes with the CLI, user config and plugin sources", (t) => {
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
  const binary = join(dir, "bin", "deveco");
  write(binary, "platform binary v1");
  const options = {
    scope: "global" as const,
    launch: { command: binary, args: ["acp"], env: {} },
  };
  const key = () => devecoCatalogCacheKey(options, pluginRoot, home, env);

  const original = key();
  assert.equal(key(), original);

  write(join(env.XDG_CONFIG_HOME, "deveco", "deveco.jsonc"), '{ "provider": {} }');
  const userConfigChanged = key();
  assert.notEqual(userConfigChanged, original);

  write(binary, "platform binary v2 - new build");
  const binaryChanged = key();
  assert.notEqual(binaryChanged, userConfigChanged);

  write(join(pluginRoot, "server", "provider.ts"), "export const value = 2;\n");
  const sourceChanged = key();
  assert.notEqual(sourceChanged, binaryChanged);

  assert.notEqual(
    devecoCatalogCacheKey(
      { scope: "global", launch: { ...options.launch, env: { FOO: "bar" } } },
      pluginRoot,
      home,
      env,
    ),
    sourceChanged,
  );
});
