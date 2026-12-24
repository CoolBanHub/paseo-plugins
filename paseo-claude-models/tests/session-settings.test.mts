import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import { envOverlay, MODEL_SELECTED_ENV } from "../server/session.ts";
import { createSessionSettings, SETTINGS_METADATA_KEY } from "../server/session-settings.ts";
import { menuModelId } from "../shared/model-id.ts";

/**
 * A session's route also travels in a `--settings` file, the one level Claude
 * Code ranks over the person's own settings `env`. These cover the file on a
 * temporary data directory, then the hooks that write it.
 */

type Config = PluginHookRequests["agent.create.before"]["config"];

const config = (extra: Record<string, unknown> = {}, cwd = "/work/project"): Config =>
  ({ provider: "claude", model: "cm:glm/glm-5.3", cwd, ...extra }) as unknown as Config;

async function temporary() {
  const root = await mkdtemp(join(tmpdir(), "claude-models-settings-"));
  const cwd = join(root, "project");
  await mkdir(cwd);
  return { root, cwd, settings: createSessionSettings({ root }), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("attach names a settings file of ours and keeps the person's --settings as its base", async () => {
  const world = await temporary();
  try {
    const original = config({ providerOptions: { fast_mode: true, extraArgs: { "replay-user-messages": "true", settings: "~/claude.json" } } });
    const attached = world.settings.attach(original, { team: "core" });
    const file = (attached.config.providerOptions?.extraArgs as { settings: string }).settings;
    assert.equal(file, join(world.root, "session-settings", basename(file)));
    assert.match(basename(file), /^[a-f0-9]{32}\.json$/);
    // Everything else the person configured stays as it was.
    assert.deepEqual(attached.config.providerOptions, {
      fast_mode: true, extraArgs: { "replay-user-messages": "true", settings: file },
    });
    assert.deepEqual(attached.metadata, { team: "core", [SETTINGS_METADATA_KEY]: { file: basename(file), source: "~/claude.json" } });
    assert.deepEqual(original.providerOptions, { fast_mode: true, extraArgs: { "replay-user-messages": "true", settings: "~/claude.json" } });
  } finally {
    await world.cleanup();
  }
});

test("a later attach keeps the file and never takes ours as the base", async () => {
  const world = await temporary();
  try {
    const first = world.settings.attach(config({ providerOptions: { extraArgs: { settings: "claude.json" } } }));
    // The daemon runs the hook again whenever it relaunches a stored agent.
    const again = world.settings.attach(first.config, first.metadata);
    assert.equal((again.config.providerOptions?.extraArgs as { settings: string }).settings, (first.config.providerOptions?.extraArgs as { settings: string }).settings);
    assert.deepEqual(again.metadata, first.metadata);

    // Metadata gone but the stored config still names our file: a fresh file,
    // and the old one is not mistaken for the person's settings.
    const fresh = world.settings.attach(again.config);
    const settings = (value: unknown) => (value as { providerOptions?: { extraArgs?: { settings?: string } } }).providerOptions?.extraArgs?.settings;
    assert.notEqual(settings(fresh.config), settings(again.config));
    assert.deepEqual(fresh.metadata, { [SETTINGS_METADATA_KEY]: { file: basename(settings(fresh.config)!)} });
  } finally {
    await world.cleanup();
  }
});

test("linkOf accepts only a file of ours", async () => {
  const world = await temporary();
  try {
    assert.equal(world.settings.linkOf(undefined), null);
    assert.equal(world.settings.linkOf({}), null);
    assert.equal(world.settings.linkOf({ [SETTINGS_METADATA_KEY]: "str" }), null);
    assert.equal(world.settings.linkOf({ [SETTINGS_METADATA_KEY]: { file: "../../etc/passwd" } }), null);
    assert.equal(world.settings.linkOf({ [SETTINGS_METADATA_KEY]: { file: `${"a".repeat(32)}.json/../../x.json` } }), null);
    const file = `${"b".repeat(32)}.json`;
    assert.deepEqual(world.settings.linkOf({ [SETTINGS_METADATA_KEY]: { file, source: '{"env":{}}' } }),
      { file: join(world.root, "session-settings", file), source: '{"env":{}}' });
  } finally {
    await world.cleanup();
  }
});

test("write puts the session's env over the person's settings and keeps the file private", async () => {
  const world = await temporary();
  try {
    await writeFile(join(world.cwd, "claude.json"), JSON.stringify({
      permissions: { allow: ["Bash(ls)"] }, env: { ANTHROPIC_BASE_URL: "https://gateway.example", API_TIMEOUT_MS: "3000000" },
    }));
    const link = { file: join(world.root, "session-settings", `${"c".repeat(32)}.json`), source: "claude.json" };
    // A relative base path is read against the session's cwd, like `claude --settings` does.
    await world.settings.write("agent-1", link, { ANTHROPIC_BASE_URL: "http://127.0.0.1:5000/route", ANTHROPIC_AUTH_TOKEN: "capability", ANTHROPIC_API_KEY: "" }, world.cwd);
    const stored = JSON.parse(await readFile(link.file, "utf8"));
    assert.deepEqual(stored, {
      permissions: { allow: ["Bash(ls)"] },
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:5000/route", API_TIMEOUT_MS: "3000000", ANTHROPIC_AUTH_TOKEN: "capability", ANTHROPIC_API_KEY: "",
      },
    });
    assert.equal((await stat(link.file)).mode & 0o777, 0o600);
    assert.equal((await stat(join(world.root, "session-settings"))).mode & 0o777, 0o700);
  } finally {
    await world.cleanup();
  }
});

test("write without a base holds only the session's env", async () => {
  const world = await temporary();
  try {
    const link = { file: join(world.root, "session-settings", `${"d".repeat(32)}.json`) };
    await world.settings.write("agent-1", link, { ANTHROPIC_AUTH_TOKEN: "capability" }, world.cwd);
    assert.deepEqual(JSON.parse(await readFile(link.file, "utf8")), { env: { ANTHROPIC_AUTH_TOKEN: "capability" } });
  } finally {
    await world.cleanup();
  }
});

test("write reads inline JSON, and refuses a base it cannot read", async () => {
  const world = await temporary();
  try {
    const file = join(world.root, "session-settings", `${"e".repeat(32)}.json`);
    await world.settings.write("agent-1", { file, source: '{"env":{"FOO":"bar"}}' }, { BAZ: "qux" }, world.cwd);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { env: { FOO: "bar", BAZ: "qux" } });

    // Only a value starting with "{" is inline JSON, as with `claude --settings`; anything else is a path.
    await writeFile(join(world.cwd, "array.json"), "[]");
    await assert.rejects(
      world.settings.write("agent-1", { file, source: "missing.json" }, {}, world.cwd),
      /无法读取 Claude 设置文件 .*missing\.json/,
    );
    await assert.rejects(
      world.settings.write("agent-1", { file, source: "[]" }, {}, world.cwd),
      /无法读取 Claude 设置文件 .*\/\[\]/,
    );
    await assert.rejects(
      world.settings.write("agent-1", { file, source: "{not json" }, {}, world.cwd),
      /不是合法 JSON/,
    );
    await assert.rejects(
      world.settings.write("agent-1", { file, source: "array.json" }, {}, world.cwd),
      /必须是 JSON 对象/,
    );
    // A failed write leaves the earlier file as it was.
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { env: { FOO: "bar", BAZ: "qux" } });
  } finally {
    await world.cleanup();
  }
});

test("release takes the capability off the disk but leaves a valid file", async () => {
  const world = await temporary();
  try {
    await writeFile(join(world.cwd, "claude.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.example" } }));
    const metadata = { [SETTINGS_METADATA_KEY]: { file: `${"f".repeat(32)}.json`, source: "claude.json" } };
    const link = world.settings.linkOf(metadata)!;
    await world.settings.write("agent-1", link, { ANTHROPIC_BASE_URL: "http://127.0.0.1:5000/route", ANTHROPIC_AUTH_TOKEN: "capability" }, world.cwd);

    await world.settings.release("agent-1", world.cwd, metadata);
    assert.deepEqual(JSON.parse(await readFile(link.file, "utf8")), { env: { ANTHROPIC_BASE_URL: "https://gateway.example" } });
    await world.settings.release("agent-1", world.cwd, metadata);
    assert.deepEqual(JSON.parse(await readFile(link.file, "utf8")), { env: { ANTHROPIC_BASE_URL: "https://gateway.example" } });

    // An agent that never wrote one, as a session that only replayed history,
    // gets no file; one this instance opened is found without metadata.
    const untouched = { [SETTINGS_METADATA_KEY]: { file: `${"9".repeat(32)}.json` } };
    await world.settings.release("agent-2", world.cwd, untouched);
    await assert.rejects(stat(world.settings.linkOf(untouched)!.file));
    await world.settings.write("agent-3", { file: join(world.root, "session-settings", `${"1".repeat(32)}.json`) }, { A: "1" }, world.cwd);
    await world.settings.release("agent-3", world.cwd);
    assert.deepEqual(JSON.parse(await readFile(join(world.root, "session-settings", `${"1".repeat(32)}.json`), "utf8")), { env: {} });
  } finally {
    await world.cleanup();
  }
});

test("the overlay carries only what the session changes", () => {
  assert.deepEqual(envOverlay({ A: "1", B: "", C: "x" }, { A: "1", B: "before" }), { B: "", C: "x" });
  // The same value already in place is the person's own, not something to pin.
  assert.deepEqual(envOverlay({ A: "1" }, { A: "1", Z: "9" }), {});
});

type Hook = (payload: any, context: { paseo: PaseoApi }) => Promise<any>;

/** The plugin's hooks against a temporary Paseo home with one saved provider. */
async function plugin() {
  const home = await mkdtemp(join(tmpdir(), "claude-models-hooks-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const data = join(home, "plugin-data", "claude-models");
  await mkdir(join(data, "keys"), { recursive: true });
  await writeFile(join(data, "providers.json"), JSON.stringify({
    version: 1,
    providers: [{
      id: "glm", label: "GLM", baseUrl: "http://127.0.0.1:1", protocol: "anthropic", authHeader: "bearer", enabled: true,
      models: [{ id: "glm-5.3-flash[1m]", label: "GLM Flash 1M", contextWindow: 1_000_000 }],
      env: { Z_AI_API_KEY: "${API_KEY}" }, aliasOverrides: {}, updatedAt: "2026-12-24T00:00:00.000Z",
    }],
  }));
  await writeFile(join(data, "keys", "glm.secret"), "sk-upstream-key\n");
  const cwd = join(home, "project");
  await mkdir(cwd);
  await writeFile(join(cwd, "claude.json"), JSON.stringify({
    permissions: { allow: ["Bash(ls)"] }, env: { ANTHROPIC_BASE_URL: "https://gateway.example", API_TIMEOUT_MS: "3000000" },
  }));
  const hooks = new Map<string, Hook>();
  const server = {
    handle: () => () => {},
    addHook: (name: string, handler: Hook) => { hooks.set(name, handler); return () => undefined; },
  } as unknown as PluginServerContext;
  const dispose = contribute(server);
  const paseo = {
    config: { get: async () => ({ config: {} }), patch: async () => ({}) },
    providers: { refresh: async () => ({}) },
    agents: { ref: () => ({ refresh: async () => ({ agent: { model: null } }) }) },
  } as unknown as PaseoApi;
  return {
    home, cwd, data,
    run: async (name: string, payload: unknown) => {
      const hook = hooks.get(name);
      if (!hook) throw new Error(`no hook registered for ${name}`);
      return hook(payload, { paseo });
    },
    cleanup: async () => {
      await dispose();
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
      await rm(home, { recursive: true, force: true });
    },
  };
}

test("a session on one of our models carries its route in a flag-level settings file", async () => {
  const world = await plugin();
  const model = menuModelId("glm", "glm-5.3-flash[1m]");
  try {
    const created = await world.run("agent.create.before", { request: {
      config: { provider: "claude", cwd: world.cwd, model, providerOptions: { extraArgs: { settings: "claude.json" } } },
      env: { PATH: "/usr/bin" }, metadata: { team: "core" }, workspaceId: null,
    } });
    const file = created.config.providerOptions.extraArgs.settings as string;
    assert.equal(file, join(world.data, "session-settings", basename(file)));
    assert.equal(created.env[MODEL_SELECTED_ENV], model);
    assert.deepEqual(created.metadata, { team: "core", [SETTINGS_METADATA_KEY]: { file: basename(file), source: "claude.json" } });

    const opened = await world.run("agent.open.before", { request: {
      agentId: "agent-1", workspaceId: null, provider: "claude", cwd: world.cwd, reason: "create", purpose: "interactive",
      title: null, background: false, labels: {}, metadata: created.metadata, tools: [], mcpServers: {}, env: created.env,
    } });
    const stored = JSON.parse(await readFile(file, "utf8"));
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    // The person's settings stay; the session's own entries win over theirs.
    assert.deepEqual(stored.permissions, { allow: ["Bash(ls)"] });
    assert.equal(stored.env.API_TIMEOUT_MS, "3000000");
    assert.match(stored.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}$/);
    assert.equal(stored.env.ANTHROPIC_BASE_URL, opened.env.ANTHROPIC_BASE_URL);
    assert.equal(stored.env.ANTHROPIC_AUTH_TOKEN, opened.env.ANTHROPIC_AUTH_TOKEN);
    assert.equal(stored.env.Z_AI_API_KEY, "sk-upstream-key");
    assert.equal(stored.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1000000");
    // Cleared credentials are pinned too, so none rides in from the person's settings.
    assert.equal(stored.env.ANTHROPIC_API_KEY, "");
    // Only what the session sets: not the environment it was built on, nor our marker.
    assert.equal(stored.env.PATH, undefined);
    assert.equal(stored.env[MODEL_SELECTED_ENV], undefined);
    assert.equal(MODEL_SELECTED_ENV in opened.env, false);

    // The file's token is the one the bridge answers: the request reaches the
    // vendor side and fails there (port 1), not at the bridge's own door.
    const response = await fetch(`${stored.env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${stored.env.ANTHROPIC_AUTH_TOKEN}`, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(response.status, 502);

    await world.run("agent.close.after", { agent: { id: "agent-1", cwd: world.cwd, metadata: created.metadata } });
    const neutral = JSON.parse(await readFile(file, "utf8"));
    assert.equal(neutral.env.ANTHROPIC_BASE_URL, "https://gateway.example");
    assert.equal("ANTHROPIC_AUTH_TOKEN" in neutral.env, false);
  } finally {
    await world.cleanup();
  }
});

test("an agent the create hook never saw runs on the bridge env alone", async () => {
  const world = await plugin();
  try {
    const opened = await world.run("agent.open.before", { request: {
      agentId: "agent-2", workspaceId: null, provider: "claude", cwd: world.cwd, reason: "resume", purpose: "interactive",
      title: null, background: false, labels: {}, metadata: {}, tools: [], mcpServers: {}, env: { [MODEL_SELECTED_ENV]: menuModelId("glm", "glm-5.3-flash[1m]") },
    } });
    assert.match(opened.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}$/);
    await assert.rejects(stat(join(world.data, "session-settings")));
  } finally {
    await world.cleanup();
  }
});

test("an agent created on another model is left to the person's settings", async () => {
  const world = await plugin();
  try {
    const untouched = await world.run("agent.create.before", { request: {
      config: { provider: "claude", cwd: world.cwd, model: "claude-sonnet-5-5" }, env: {}, metadata: {}, workspaceId: null,
    } });
    assert.equal(untouched, undefined);
    const open = (metadata: unknown) => world.run("agent.open.before", { request: {
      agentId: "agent-3", workspaceId: null, provider: "claude", cwd: world.cwd, reason: "create", purpose: "interactive",
      title: null, background: false, labels: {}, metadata, tools: [], mcpServers: {}, env: {},
    } });
    assert.equal(await open({}), undefined);
  } finally {
    await world.cleanup();
  }
});
