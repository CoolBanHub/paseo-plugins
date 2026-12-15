import assert from "node:assert/strict";
import test from "node:test";
import type { AcpToolCallSnapshot, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderCatalog, ProviderConfigState } from "@getpaseo/plugin/server/provider";
import { devecoTransformer } from "../server/deveco-transformers.ts";

function catalog(): ProviderCatalog {
  return {
    models: [
      { id: "deveco/GLM-5.3", label: "DevEco Code/GLM-5.3" },
      { id: "other/model", label: "Other/model" },
    ],
    modes: [
      { id: "build", label: "build", description: "default" },
      { id: "goal", label: "goal", description: "goal" },
      { id: "plan", label: "plan", description: "plan" },
      { id: "custom", label: "custom", description: "custom" },
    ],
    thinkingOptions: [{ id: "low", label: "Low" }],
    defaultModel: "deveco/GLM-5.3",
    defaultMode: "build",
    defaultThinkingOption: "low",
  };
}

function config(): ProviderConfigState {
  return {
    ...catalog(),
    models: catalog().models,
    modes: catalog().modes,
    thinkingOptions: catalog().thinkingOptions ?? [],
  };
}

function call(overrides: Partial<AcpToolCallSnapshot>): AcpToolCallSnapshot {
  return {
    id: "call-1",
    title: "tool",
    status: "completed",
    input: null,
    output: null,
    locations: [],
    ...overrides,
  };
}

const transform = devecoTransformer as Required<Pick<AcpTransformer, "discover" | "config" | "toolCall">>;

test("discovery strips the DevEco label prefix and decorates modes", async () => {
  const result = await transform.discover(catalog(), {} as never);
  assert.deepEqual(result.models, [
    { id: "deveco/GLM-5.3", label: "GLM-5.3" },
    { id: "other/model", label: "Other/model" },
  ]);
  assert.deepEqual(
    result.modes.map((mode) => [mode.id, mode.label]),
    [
      ["build", "构建"],
      ["goal", "目标"],
      ["plan", "计划"],
      ["custom", "custom"],
    ],
  );
  assert.equal(result.modes[0]?.description, "默认模式：按配置的权限执行工具。");
  assert.equal(result.modes[3]?.description, "custom");
  assert.equal(result.defaultModel, "deveco/GLM-5.3");
});

test("session config snapshots receive the same labels", async () => {
  const state = config();
  const result = await transform.config(state, {} as never);
  assert.equal(result.models[0]?.label, "GLM-5.3");
  assert.equal(result.modes[0]?.label, "构建");
  assert.equal(result.modes[2]?.label, "计划");
});

test("write calls become write rows instead of empty edit rows", async () => {
  const result = await transform.toolCall(
    call({
      kind: "edit",
      title: "write",
      input: { filePath: "/tmp/a.txt", content: "written by probe" },
      locations: ["/tmp/a.txt"],
    }),
    {} as never,
  );
  assert.deepEqual(result.detail, {
    type: "write",
    filePath: "/tmp/a.txt",
    content: "written by probe",
  });
});

test("edit calls with old/new strings keep their standard edit detail", async () => {
  const input = call({
    kind: "edit",
    title: "edit",
    input: { filePath: "/tmp/a.txt", oldString: "old", newString: "new" },
  });
  const result = await transform.toolCall(input, {} as never);
  assert.equal(result, input);
});

test("shell calls carry command, output and DevEco's metadata.exit code", async () => {
  const result = await transform.toolCall(
    call({
      kind: "execute",
      title: "cat hello.txt",
      input: { command: "cat hello.txt", cwd: "/tmp/project" },
      output: { output: "written by probe", metadata: { exit: 0 } },
      content: [{ type: "content", content: { type: "text", text: "written by probe" } }],
    }),
    {} as never,
  );
  assert.deepEqual(result.detail, {
    type: "shell",
    command: "cat hello.txt",
    cwd: "/tmp/project",
    output: "written by probe",
    exitCode: 0,
  });
});

test("unrelated tool calls pass through unchanged", async () => {
  const input = call({ kind: "read", title: "hello.txt", input: { filePath: "/tmp/hello.txt" } });
  const result = await transform.toolCall(input, {} as never);
  assert.equal(result, input);
});
