import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addressProblem,
  afterList,
  changeLog,
  displayAddress,
  fetchedEntry,
  isInMenu,
  isModelEnabled,
  keyProblem,
  modelCounts,
  modelName,
  modelProblem,
  providerInput,
  readWindow,
  searchModels,
  sourceStatus,
  withModelEdited,
  withModelsAdded,
  withModelSwitched,
  withoutModel,
} from "../client/models.ts";
import type { ProviderView } from "../shared/contracts.ts";

/** A provider as the page sees it: three models, the third switched off, Haiku mapped onto the second. */
const view = (changes: Partial<ProviderView> = {}): ProviderView => ({
  id: "glm",
  label: "GLM（智谱）",
  baseUrl: "https://open.bigmodel.cn/api/anthropic",
  protocol: "anthropic",
  authHeader: "bearer",
  enabled: true,
  models: [
    { id: "glm-5.3", label: "GLM-5.3" },
    { id: "glm-4.6", label: "GLM-4.6", contextWindow: 204_800, description: "上一代旗舰" },
    { id: "glm-5.3[1m]", label: "GLM-5.3 1M", enabled: false },
  ],
  env: { Z_AI_API_KEY: "${API_KEY}" },
  aliasOverrides: { haiku: "glm-4.6" },
  keyConfigured: true,
  keyHint: "••••1234",
  updatedAt: "2026-12-10T00:00:00.000Z",
  ...changes,
});

test("a model is in the picker unless it was switched off; a source needs to be on and to hold a key", () => {
  assert.equal(isModelEnabled({}), true);
  assert.equal(isModelEnabled({ enabled: true }), true);
  assert.equal(isModelEnabled({ enabled: false }), false);
  assert.equal(isInMenu(view()), true);
  assert.equal(isInMenu(view({ enabled: false })), false);
  assert.equal(isInMenu(view({ keyConfigured: false })), false);
  // No key comes first: a stopped source without a key still has no key.
  assert.equal(sourceStatus(view()), "on");
  assert.equal(sourceStatus(view({ enabled: false })), "off");
  assert.equal(sourceStatus(view({ enabled: false, keyConfigured: false })), "noKey");
});

test("counts say what the picker offers and what is switched off; a stopped source's models are neither", () => {
  assert.deepEqual(modelCounts([view()]), { inPicker: 2, hidden: 1 });
  assert.deepEqual(modelCounts([view(), view({ id: "kimi", enabled: false })]), { inPicker: 2, hidden: 2 });
  assert.deepEqual(modelCounts([view({ keyConfigured: false })]), { inPicker: 0, hidden: 1 });
  assert.deepEqual(modelCounts([]), { inPicker: 0, hidden: 0 });
});

test("search matches ids and names whatever the case, in the stored order", () => {
  const models = view().models;
  assert.deepEqual(searchModels(models, "").map((model) => model.id), ["glm-5.3", "glm-4.6", "glm-5.3[1m]"]);
  assert.deepEqual(searchModels(models, "  ").map((model) => model.id), ["glm-5.3", "glm-4.6", "glm-5.3[1m]"]);
  assert.deepEqual(searchModels(models, "GLM-4").map((model) => model.id), ["glm-4.6"]);
  assert.deepEqual(searchModels(models, "[1M]").map((model) => model.id), ["glm-5.3[1m]"]);
  assert.deepEqual(searchModels(models, "nothing"), []);
  // A copy, so a caller cannot reorder what the page holds.
  assert.notEqual(searchModels(models, ""), models);
});

test("names and addresses read as the page shows them", () => {
  assert.equal(modelName({ id: "glm-5.3", label: " GLM-5.3 " }), "GLM-5.3");
  assert.equal(modelName({ id: "glm-5.3", label: "" }), "glm-5.3");
  assert.equal(displayAddress("https://open.bigmodel.cn/api/anthropic"), "open.bigmodel.cn/api/anthropic");
  assert.equal(displayAddress("http://127.0.0.1:6891"), "127.0.0.1:6891");
});

test("the save request is the provider as stored, key aside, with the change on top", () => {
  const input = providerInput(view(), { enabled: false });
  assert.equal(input.id, "glm");
  assert.equal(input.label, "GLM（智谱）");
  assert.equal(input.baseUrl, view().baseUrl);
  assert.equal(input.enabled, false);
  assert.deepEqual(input.env, { Z_AI_API_KEY: "${API_KEY}" });
  assert.deepEqual(input.aliasOverrides, { haiku: "glm-4.6" });
  // The flag is carried only where it says "off"; nothing else about a model is lost.
  assert.deepEqual(input.models, [
    { id: "glm-5.3", label: "GLM-5.3" },
    { id: "glm-4.6", label: "GLM-4.6", description: "上一代旗舰", contextWindow: 204_800 },
    { id: "glm-5.3[1m]", label: "GLM-5.3 1M", enabled: false },
  ]);
  // Left out, the key keeps the stored one.
  assert.equal("apiKey" in input, false);
});

test("switching a model changes that one flag and nothing else", () => {
  const off = withModelSwitched(view(), "glm-4.6", false);
  assert.deepEqual(off.models.map((model) => model.enabled), [undefined, false, false]);
  const on = withModelSwitched(view(), "glm-5.3[1m]", true);
  assert.deepEqual(on.models.map((model) => model.enabled), [undefined, undefined, true]);
  assert.deepEqual(on.env, view().env);
  assert.deepEqual(on.aliasOverrides, view().aliasOverrides);
});

test("editing a model's id carries an alias that named it over to the new id", () => {
  const edited = withModelEdited(view(), "glm-4.6", { id: "glm-4.6-plus", label: "GLM 4.6 Plus" });
  assert.equal(edited.models[1]!.id, "glm-4.6-plus");
  assert.equal(edited.models[1]!.label, "GLM 4.6 Plus");
  // What was not edited stays: the window and the description of that model, the others entirely.
  assert.equal(edited.models[1]!.contextWindow, 204_800);
  assert.equal(edited.models[1]!.description, "上一代旗舰");
  assert.deepEqual(edited.aliasOverrides, { haiku: "glm-4.6-plus" });
  const renamed = withModelEdited(view(), "glm-5.3", { id: "glm-5.3", label: "改名" });
  assert.deepEqual(renamed.aliasOverrides, { haiku: "glm-4.6" });
});

test("removing a model sends an alias that named it back to automatic", () => {
  const without = withoutModel(view(), "glm-4.6");
  assert.deepEqual(without.models.map((model) => model.id), ["glm-5.3", "glm-5.3[1m]"]);
  assert.deepEqual(without.aliasOverrides, {});
  // A model nobody mapped stays mapped where it was.
  assert.deepEqual(withoutModel(view(), "glm-5.3").aliasOverrides, { haiku: "glm-4.6" });
});

test("adding models appends the new ones and leaves the ones already there alone", () => {
  const added = withModelsAdded(view(), [
    { id: "glm-4.6", label: "会覆盖吗" },
    { id: "glm-4.5-air", label: "GLM-4.5-Air", contextWindow: 204_800 },
  ]);
  assert.deepEqual(added.models.map((model) => model.id), ["glm-5.3", "glm-4.6", "glm-5.3[1m]", "glm-4.5-air"]);
  assert.equal(added.models[1]!.label, "GLM-4.6");
  assert.deepEqual(added.models[3], { id: "glm-4.5-air", label: "GLM-4.5-Air", contextWindow: 204_800 });
});

test("a list from the server replaces what was shown, except a change made while it was on its way", () => {
  const shown = [withModelSwitched(view(), "glm-4.6", false), view({ id: "kimi", label: "Kimi" })];
  // Asked for, then GLM-4.6 was switched off on the page, then Kimi was deleted elsewhere.
  const listed = [view()];
  // Nothing changed since the list was asked for: the server's word, and a provider it no longer lists is gone.
  assert.deepEqual(afterList(listed, listed, () => false), listed);
  assert.deepEqual(afterList(shown, listed, () => false), listed);
  // GLM-4.6 was switched off after the list was asked for: that is newer than the list, and stays.
  const kept = afterList(shown, listed, (id) => id === "glm");
  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.models[1]!.enabled, false);
  // Still in server order.
  assert.deepEqual(afterList([], [view({ id: "kimi" }), view()], () => false).map((provider) => provider.id), ["kimi", "glm"]);
});

test("changes are counted per provider, and told apart by when the counts were taken", () => {
  const log = changeLog();
  const first = log.take();
  assert.equal(log.since(first, "glm"), false);
  log.note("glm");
  assert.equal(log.since(first, "glm"), true);
  assert.equal(log.since(first, "kimi"), false);
  // Taken again after that change: only what comes later counts.
  const second = log.take();
  assert.equal(log.since(second, "glm"), false);
  log.note("glm");
  assert.equal(log.since(second, "glm"), true);
  assert.equal(log.since(first, "glm"), true);
  // The counts taken earlier do not move with the log.
  assert.equal(first.size, 0);
  assert.equal(second.get("glm"), 1);
});

test("a model as the endpoint listed it becomes what the provider stores", () => {
  assert.deepEqual(fetchedEntry({ id: "m", label: "M", contextWindow: 360_000 }), { id: "m", label: "M", contextWindow: 360_000 });
  assert.deepEqual(fetchedEntry({ id: "m" }), { id: "m", label: "" });
});

test("a context window is read, left out, or refused", () => {
  assert.deepEqual(readWindow(""), {});
  assert.deepEqual(readWindow(" 204800 "), { value: 204_800 });
  assert.deepEqual(readWindow("204800.5").problem, "上下文窗口需为不小于 4096 的数字");
  assert.deepEqual(readWindow("4095").problem, "上下文窗口需为不小于 4096 的数字");
  assert.deepEqual(readWindow("4k").problem, "上下文窗口需为不小于 4096 的数字");
});

test("a model's fields are checked before they are saved: empty, illegal, taken, window", () => {
  const others = view().models;
  assert.equal(modelProblem({ id: "glm-5.3-air" }, others), null);
  assert.deepEqual(modelProblem({ id: "  " }, others), { at: "id", text: "请填写模型 ID" });
  assert.deepEqual(modelProblem({ id: "bad id" }, others), { at: "id", text: "模型 ID 含非法字符（1M 窗口标识只能用小写 [1m] 结尾）" });
  assert.deepEqual(modelProblem({ id: "glm-5.3" }, others), { at: "id", text: "这个模型已经在列表里" });
  // An edit is checked against the other models, so it does not collide with itself.
  assert.equal(modelProblem({ id: "glm-5.3" }, others.slice(1)), null);
  // The window's problem is said under the window's field.
  assert.deepEqual(modelProblem({ id: "m", window: 4095 }, []), { at: "window", text: "上下文窗口需为不小于 4096 的数字" });
  assert.equal(modelProblem({ id: "m", window: 4096 }, []), null);
});

test("an address and a key are checked as typed, and the key is never repeated", () => {
  assert.equal(addressProblem(" http://127.0.0.1:6891 "), null);
  assert.equal(addressProblem(""), "请填写 API 地址");
  assert.equal(addressProblem("not an address"), "API 地址格式不正确，要带上 https://");
  assert.equal(keyProblem(" sk-good-key-1234 "), null);
  assert.equal(keyProblem(""), "请填写 API Key");
  assert.equal(keyProblem("short"), "API Key 格式不正确");
  assert.equal(keyProblem("has a space in it"), "API Key 格式不正确");
  assert.equal(keyProblem("x".repeat(513)), "API Key 格式不正确");
});
