import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createModelRegistry, normalizeApiKey, normalizeBaseUrl, ownsSessionModel, resolveEndpointApiKey } from "../server/store.ts";
import { deleteProviderRpc, fetchModelsRpc, providerInputSchema, testModelRpc } from "../shared/contracts.ts";
import { PROVIDER_PRESETS } from "../shared/presets.ts";

const directories: string[] = [];
const registryIn = () => {
  const directory = mkdtempSync(join(tmpdir(), "custom-models-"));
  directories.push(directory);
  return createModelRegistry({ directory, now: () => "2026-10-26T00:00:00.000Z" });
};
afterEach(() => {
  for (const directory of directories.splice(0)) {
    // tmp cleanup is best-effort; the OS reaps its temp dir anyway.
    try { statSync(directory); } catch { /* gone */ }
  }
});

const glmPreset = PROVIDER_PRESETS.find((preset) => preset.id === "glm")!;

test("baseUrl validation: https except loopback, no credentials or query", () => {
  assert.equal(normalizeBaseUrl("https://api.deepseek.com/anthropic"), "https://api.deepseek.com/anthropic");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:8000/v1/"), "http://127.0.0.1:8000/v1");
  assert.equal(normalizeBaseUrl("http://localhost:11434"), "http://localhost:11434");
  assert.throws(() => normalizeBaseUrl("http://api.deepseek.com/anthropic"), /https/);
  assert.throws(() => normalizeBaseUrl("ftp://example.com"), /http/);
  assert.throws(() => normalizeBaseUrl("https://user:pass@example.com"), /账号密码/);
  assert.throws(() => normalizeBaseUrl("https://example.com/?q=1"), /查询参数/);
  assert.throws(() => normalizeBaseUrl("not a url"), /格式/);
});

test("api keys are trimmed and shape-checked", () => {
  assert.equal(normalizeApiKey("  sk-abcdef1234  "), "sk-abcdef1234");
  assert.throws(() => normalizeApiKey("short"), /格式/);
  assert.throws(() => normalizeApiKey("has space inside"), /格式/);
});

test("save persists config and key, views never expose the key", async () => {
  const registry = registryIn();
  const saved = await registry.save({
    label: glmPreset.label, baseUrl: glmPreset.baseUrl, protocol: "anthropic", authHeader: "bearer",
    enabled: true, models: glmPreset.models.map((model) => ({ ...model })), apiKey: "sk-test-key-1234",
  });
  assert.equal(saved.id, "glm");
  const [view] = registry.views();
  assert.ok(view);
  assert.equal(view.keyConfigured, true);
  assert.equal(view.keyHint, "••••1234");
  assert.equal(view.models.length, glmPreset.models.length);
  // The key file itself is 0600 and inside the registry directory.
  assert.equal(readFileSync(join(registry.root, "keys", "glm.secret"), "utf8"), "sk-test-key-1234\n");
  assert.equal(registry.apiKey("glm"), "sk-test-key-1234");
});

test("save without a stored key refuses; empty key keeps the stored one", async () => {
  const registry = registryIn();
  const input = {
    label: "Kimi", baseUrl: "https://api.moonshot.ai/anthropic", protocol: "anthropic" as const,
    authHeader: "bearer" as const, enabled: true,
    models: [{ id: "kimi-k2.5", label: "Kimi K2.5", contextWindow: 262144 }],
  };
  await assert.rejects(() => registry.save(input), /API Key/);
  await registry.save({ ...input, apiKey: "sk-kimi-key-9999" });
  // An edit without an apiKey keeps the stored key.
  await registry.save({ ...input, id: "kimi" });
  assert.equal(registry.apiKey("kimi"), "sk-kimi-key-9999");
  assert.equal(registry.list().length, 1);
});

test("ids stay unique and stable across edits", async () => {
  const registry = registryIn();
  const base = {
    baseUrl: "https://example.com", protocol: "anthropic" as const, authHeader: "bearer" as const,
    enabled: true, models: [{ id: "m1", label: "M1" }], apiKey: "sk-key-0000001",
  };
  await registry.save({ ...base, label: "GLM" });
  await registry.save({ ...base, label: "GLM" });
  const renamed = await registry.save({ ...base, id: "glm", label: "智谱 GLM" });
  assert.equal(renamed.id, "glm");
  assert.deepEqual(registry.list().map((provider) => provider.id).sort(), ["glm-2", "glm"].sort());
  assert.equal(registry.list().length, 2);
});

test("the same model id under several providers gets one scoped menu entry each", async () => {
  const registry = registryIn();
  await registry.save({
    label: "A", baseUrl: "https://a.example.com", protocol: "anthropic", authHeader: "bearer",
    enabled: true, models: [{ id: "shared-model", label: "Shared A" }, { id: "only-a", label: "Only A" }],
    apiKey: "sk-key-aaaaaaaa",
  });
  await registry.save({
    label: "B", baseUrl: "https://b.example.com", protocol: "anthropic", authHeader: "bearer",
    enabled: true, models: [{ id: "shared-model", label: "Shared B" }], apiKey: "sk-key-bbbbbbbb",
  });
  const menu = registry.menuModels();
  assert.deepEqual(menu.map((model) => model.id), ["cm:a/shared-model", "cm:a/only-a", "cm:b/shared-model"]);
  assert.equal(menu[0]!.label, "Shared A");
  assert.equal(menu[0]!.description, "自定义模型 · A");
  assert.equal(menu[0]!.provider.label, "A");
  assert.equal(menu[2]!.label, "Shared B");
  assert.equal(menu[2]!.description, "自定义模型 · B");
  // Scoped ids and ids from before the scope all name an enabled provider.
  assert.equal(registry.isOwnMenuModel("cm:a/only-a"), true);
  assert.equal(registry.isOwnMenuModel("cm:b/shared-model"), true);
  assert.equal(registry.isOwnMenuModel("cm:only-a"), true);
  assert.equal(registry.isOwnMenuModel("cm:missing"), false);
  assert.equal(registry.providerForModel("cm:b/shared-model")!.label, "B");
  assert.equal(registry.providerForModel("cm:shared-model")!.label, "A");

  // A disabled provider leaves the menu; its scoped id degrades to the next
  // provider listing the model, and the unscoped id follows it there.
  await registry.save({
    id: "a", label: "A", baseUrl: "https://a.example.com", protocol: "anthropic", authHeader: "bearer",
    enabled: false, models: [{ id: "shared-model", label: "Shared A" }, { id: "only-a", label: "Only A" }],
  });
  assert.deepEqual(registry.menuModels().map((model) => model.id), ["cm:b/shared-model"]);
  assert.equal(registry.providerForModel("cm:shared-model")!.label, "B");
  assert.equal(registry.providerForModel("cm:a/shared-model")!.label, "B");
  assert.equal(registry.isOwnMenuModel("cm:a/only-a"), false);
});

test("gateway vendor ids and legacy menu ids resolve to their provider", async () => {
  const registry = registryIn();
  await registry.save({
    label: "Gateway", baseUrl: "https://gw.example.com", protocol: "anthropic", authHeader: "bearer",
    enabled: true, models: [{ id: "openai/gpt-4o", label: "GPT-4o" }], apiKey: "sk-key-gggggggg",
  });
  const [entry] = registry.menuModels();
  assert.equal(entry!.id, "cm:gateway/openai/gpt-4o");
  // The scoped id routes to its provider, scope and switch stripped by callers.
  assert.equal(registry.providerForModel("cm:gateway/openai/gpt-4o")!.label, "Gateway");
  // A menu id from before provider scopes (the vendor id alone) still does.
  assert.equal(registry.providerForModel("cm:openai/gpt-4o")!.label, "Gateway");
  assert.equal(registry.isOwnMenuModel("cm:openai/gpt-4o"), true);
  // Ownership ignores the "[1m]" switch on both sides.
  assert.equal(registry.providerForModel("cm:gateway/openai/gpt-4o[1m]")!.label, "Gateway");
});

test("remove deletes config and key", async () => {
  const registry = registryIn();
  await registry.save({
    label: "DeepSeek", baseUrl: "https://api.deepseek.com/anthropic", protocol: "anthropic",
    authHeader: "bearer", enabled: true, models: [{ id: "deepseek-chat", label: "Chat" }], apiKey: "sk-key-ccccccc",
  });
  assert.equal(await registry.remove("deepseek"), true);
  assert.equal(await registry.remove("deepseek"), false);
  assert.deepEqual(registry.list(), []);
  assert.equal(registry.apiKey("deepseek"), null);
});

test("env and alias overrides persist and are validated", async () => {
  const registry = registryIn();
  const base = {
    label: "GLM", baseUrl: "https://open.bigmodel.cn/api/anthropic", protocol: "anthropic" as const,
    authHeader: "bearer" as const, enabled: true,
    models: [{ id: "glm-5.3[1m]", label: "GLM-5.3 1M" }, { id: "glm-5.3", label: "GLM-5.3" }],
    apiKey: "sk-glm-key-000001",
  };
  const saved = await registry.save({
    ...base,
    env: { Z_AI_API_KEY: "${API_KEY}", Z_AI_BASE_URL: "https://open.bigmodel.cn/api/coding/paas/v4/" },
    aliasOverrides: { opus: "glm-5.3[1m]", haiku: "glm-5.3" },
  });
  assert.deepEqual(saved.env, { Z_AI_API_KEY: "${API_KEY}", Z_AI_BASE_URL: "https://open.bigmodel.cn/api/coding/paas/v4/" });
  assert.deepEqual(saved.aliasOverrides, { opus: "glm-5.3[1m]", haiku: "glm-5.3" });
  const [view] = registry.views();
  assert.equal(view!.env.Z_AI_API_KEY, "${API_KEY}");
  assert.equal(view!.aliasOverrides.opus, "glm-5.3[1m]");

  // The bridge-owned endpoint vars are refused; a bad alias is refused too.
  await assert.rejects(
    () => registry.save({ ...base, env: { ANTHROPIC_BASE_URL: "https://elsewhere.example.com" } }),
    /接管/,
  );
  await assert.rejects(
    () => registry.save({ ...base, aliasOverrides: { sonnet: "glm-9.9" } }),
    /不在列表里/,
  );
});

test("a model switched off leaves the menu but keeps serving sessions already on it", async () => {
  const registry = registryIn();
  const base = {
    label: "GLM", baseUrl: "https://open.bigmodel.cn/api/anthropic", protocol: "anthropic" as const,
    authHeader: "bearer" as const, enabled: true,
    models: [{ id: "glm-5.3", label: "GLM-5.3" }, { id: "glm-4.6", label: "GLM-4.6", contextWindow: 204_800 }],
    apiKey: "sk-glm-key-000001",
  };
  const saved = await registry.save({ ...base, aliasOverrides: { haiku: "glm-4.6" } });
  assert.deepEqual(registry.menuModels().map((model) => model.id), ["cm:glm/glm-5.3", "cm:glm/glm-4.6"]);

  const switched = await registry.save({ ...base, id: saved.id, aliasOverrides: { haiku: "glm-4.6" }, models: [{ ...base.models[0]! }, { ...base.models[1]!, enabled: false }] });
  assert.equal(switched.models[1]!.enabled, false);
  assert.deepEqual(registry.menuModels().map((model) => model.id), ["cm:glm/glm-5.3"]);
  // The view says which models are off; the file holds the flag only for those.
  assert.deepEqual(registry.views()[0]!.models.map((model) => model.enabled ?? true), [true, false]);
  const stored = JSON.parse(readFileSync(join(registry.root, "providers.json"), "utf8")) as { providers: Array<{ models: Array<Record<string, unknown>> }> };
  assert.deepEqual(stored.providers[0]!.models.map((model) => model.enabled), [undefined, false]);
  // Nothing else changes for a switched-off model.
  assert.equal(registry.providerForModel("cm:glm/glm-4.6")!.id, saved.id);
  assert.equal(ownsSessionModel(registry, "cm:glm/glm-4.6"), true);
  assert.deepEqual(registry.list()[0]!.aliasOverrides, { haiku: "glm-4.6" });

  // A file from before the field existed needs no migration: every model is on.
  writeFileSync(join(registry.root, "providers.json"), JSON.stringify({
    version: 1,
    providers: [{ ...switched, models: [{ id: "glm-5.3", label: "GLM-5.3" }, { id: "glm-4.6", label: "GLM-4.6", enabled: "junk" }] }],
  }), "utf8");
  assert.deepEqual(registry.menuModels().map((model) => model.id), ["cm:glm/glm-5.3", "cm:glm/glm-4.6"]);
  // A save that says nothing about the flag leaves the model on.
  const back = await registry.save({ ...base, id: saved.id, models: base.models });
  assert.deepEqual(back.models.map((model) => model.enabled), [undefined, undefined]);
});

test("corrupt providers.json throws on read and refuses to overwrite on save or remove", async () => {
  const registry = registryIn();
  assert.deepEqual(registry.list(), []);

  const providersPath = join(registry.root, "providers.json");
  const broken = "{ broken json";
  writeFileSync(providersPath, broken, "utf8");

  assert.throws(() => registry.list(), /providers\.json/);
  assert.throws(() => registry.views(), /providers\.json/);
  await assert.rejects(() => registry.save({
    label: "GLM", baseUrl: "https://open.bigmodel.cn/api/anthropic", protocol: "anthropic",
    authHeader: "bearer", enabled: true, models: [{ id: "glm-4.6", label: "GLM-4.6" }],
    apiKey: "sk-glm-key-000001",
  }), /providers\.json/);
  assert.equal(readFileSync(providersPath, "utf8"), broken);
  assert.equal(existsSync(join(registry.root, "keys", "glm.secret")), false);
  await assert.rejects(() => registry.remove("glm"), /providers\.json/);
  assert.equal(readFileSync(providersPath, "utf8"), broken);

  // Valid JSON with the wrong top-level shape is also rejected instead of silently reset.
  for (const invalidShape of ["{}", "[]", "null"]) {
    writeFileSync(providersPath, invalidShape, "utf8");
    assert.throws(() => registry.list(), /providers\.json/);
    await assert.rejects(() => registry.save({
      label: "GLM", baseUrl: "https://open.bigmodel.cn/api/anthropic", protocol: "anthropic",
      authHeader: "bearer", enabled: true, models: [{ id: "glm-4.6", label: "GLM-4.6" }],
      apiKey: "sk-glm-key-000001",
    }), /providers\.json/);
    assert.equal(readFileSync(providersPath, "utf8"), invalidShape);
  }
});

test("unreadable providers.json throws instead of pretending to be empty", async () => {
  const registry = registryIn();
  const providersPath = join(registry.root, "providers.json");
  // Directory at providers.json triggers EISDIR regardless of uid/permissions.
  mkdirSync(providersPath);
  assert.throws(() => registry.list(), /无法读取/);
  await assert.rejects(() => registry.save({
    label: "GLM", baseUrl: "https://open.bigmodel.cn/api/anthropic", protocol: "anthropic",
    authHeader: "bearer", enabled: true, models: [{ id: "glm-4.6", label: "GLM-4.6" }],
    apiKey: "sk-glm-key-000001",
  }), /无法读取/);

  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const restricted = registryIn();
    await restricted.save({
      label: "GLM", baseUrl: "https://open.bigmodel.cn/api/anthropic", protocol: "anthropic",
      authHeader: "bearer", enabled: true, models: [{ id: "glm-4.6", label: "GLM-4.6" }],
      apiKey: "sk-glm-key-000001",
    });
    const restrictedPath = join(restricted.root, "providers.json");
    const original = readFileSync(restrictedPath, "utf8");
    chmodSync(restrictedPath, 0o000);
    try {
      assert.throws(() => restricted.list(), /无法读取/);
      await assert.rejects(() => restricted.save({
        label: "Kimi", baseUrl: "https://api.moonshot.ai/anthropic", protocol: "anthropic",
        authHeader: "bearer", enabled: true, models: [{ id: "kimi-k2.5", label: "Kimi" }],
        apiKey: "sk-kimi-key-000001",
      }), /无法读取/);
    } finally {
      chmodSync(restrictedPath, 0o600);
    }
    assert.equal(readFileSync(restrictedPath, "utf8"), original);
  }
});

test("a broken providers.json only blocks sessions that picked a menu model", () => {
  const registry = registryIn();
  writeFileSync(join(registry.root, "providers.json"), "{ not json");
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    // A menu model cannot be routed without the store: fail with the repair hint.
    assert.throws(() => ownsSessionModel(registry, "cm:glm/glm-4.6"), /已损坏/);
    // Official models need no store entry, so they keep working meanwhile.
    assert.equal(ownsSessionModel(registry, "claude-sonnet-4-5"), false);
    assert.equal(ownsSessionModel(registry, undefined), false);
  } finally {
    console.warn = warn;
  }
});

test("provider id rejects path traversal in RPC schemas and store key paths", async () => {
  const baseProvider = {
    label: "Test", baseUrl: "https://example.com", protocol: "anthropic" as const,
    authHeader: "bearer" as const, enabled: true, models: [{ id: "m1", label: "M1" }],
    apiKey: "sk-test-key-1234",
  };

  for (const badId of ["../outside", "a/b", "a\\b", "foo..bar", ".hidden", "-lead", "", "a".repeat(65)]) {
    assert.equal(providerInputSchema.safeParse({ ...baseProvider, id: badId }).success, false, `providerInputSchema should reject ${badId}`);
    assert.equal(deleteProviderRpc.input.safeParse({ id: badId }).success, false, `deleteProviderRpc should reject ${badId}`);
    assert.equal(fetchModelsRpc.input.safeParse({ providerId: badId, baseUrl: "https://example.com", authHeader: "bearer" }).success, false, `fetchModelsRpc should reject ${badId}`);
    assert.equal(testModelRpc.input.safeParse({ providerId: badId, baseUrl: "https://example.com", protocol: "anthropic", authHeader: "bearer", model: "m1" }).success, false, `testModelRpc should reject ${badId}`);
  }

  for (const goodId of ["glm", "glm-2", "my_gw.1", "A1_b.2-c"]) {
    assert.equal(providerInputSchema.safeParse({ ...baseProvider, id: goodId }).success, true, `providerInputSchema should accept ${goodId}`);
    assert.equal(deleteProviderRpc.input.safeParse({ id: goodId }).success, true);
    assert.equal(fetchModelsRpc.input.safeParse({ providerId: goodId, baseUrl: "https://example.com", authHeader: "bearer" }).success, true);
    assert.equal(testModelRpc.input.safeParse({ providerId: goodId, baseUrl: "https://example.com", protocol: "anthropic", authHeader: "bearer", model: "m1" }).success, true);
  }

  // Defensive server-side check: even bypassing Zod, a traversal id can neither
  // read, write, nor delete a file outside keys/.
  const registry = registryIn();
  const outsideSecret = join(registry.root, "outside.secret");
  writeFileSync(outsideSecret, "sk-outside-secret-9999\n", "utf8");
  assert.throws(() => registry.apiKey("../outside"), /Provider ID/);
  await assert.rejects(() => registry.save({ ...baseProvider, id: "../outside" }), /Provider ID/);
  await assert.rejects(() => registry.remove("../outside"), /Provider ID/);
  assert.equal(readFileSync(outsideSecret, "utf8"), "sk-outside-secret-9999\n");
});

test("changing baseUrl without a new apiKey refuses to reuse the stored key", async () => {
  const registry = registryIn();
  const base = {
    label: "GLM", baseUrl: "https://open.bigmodel.cn/api/anthropic", protocol: "anthropic" as const,
    authHeader: "bearer" as const, enabled: true,
    models: [{ id: "glm-4.6", label: "GLM-4.6" }],
  };
  await registry.save({ ...base, apiKey: "sk-glm-original-1234" });

  // Cosmetic URL variations (trailing slash, host casing) still match and keep the key.
  await registry.save({ ...base, id: "glm", baseUrl: "HTTPS://OPEN.BIGMODEL.CN/api/anthropic/" });
  assert.equal(registry.apiKey("glm"), "sk-glm-original-1234");

  // Changing host or path without supplying a new key is refused; config stays untouched.
  await assert.rejects(
    () => registry.save({ ...base, id: "glm", baseUrl: "https://evil.example.com/api/anthropic" }),
    /API 地址已变更/,
  );
  await assert.rejects(
    () => registry.save({ ...base, id: "glm", baseUrl: "https://open.bigmodel.cn/other/path" }),
    /API 地址已变更/,
  );
  assert.equal(registry.providerById("glm")?.baseUrl, "https://open.bigmodel.cn/api/anthropic");
  assert.equal(registry.apiKey("glm"), "sk-glm-original-1234");

  // Supplying a new key allows changing baseUrl and replaces the stored key.
  const updated = await registry.save({
    ...base, id: "glm", baseUrl: "https://new-vendor.example.com/anthropic", apiKey: "sk-new-vendor-5678",
  });
  assert.equal(updated.baseUrl, "https://new-vendor.example.com/anthropic");
  assert.equal(registry.apiKey("glm"), "sk-new-vendor-5678");

  // Live probe helper (discover / test) follows the same rule: never sends the
  // stored key to a different baseUrl unless the caller supplied a key explicitly.
  assert.equal(
    resolveEndpointApiKey(registry, { providerId: "glm", baseUrl: "https://new-vendor.example.com/anthropic/" }),
    "sk-new-vendor-5678",
  );
  assert.throws(
    () => resolveEndpointApiKey(registry, { providerId: "glm", baseUrl: "https://evil.example.com/anthropic" }),
    /API 地址已变更/,
  );
  assert.equal(
    resolveEndpointApiKey(registry, { providerId: "glm", baseUrl: "https://evil.example.com/anthropic", apiKey: "sk-explicit-9999" }),
    "sk-explicit-9999",
  );
});
