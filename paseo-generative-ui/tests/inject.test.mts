import test from "node:test";
import assert from "node:assert/strict";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { SYSTEM_PROMPT } from "../shared/protocol.ts";
import { registerInjection, withInstructions } from "../server/inject.ts";

type Hook = (payload: { request: PluginSessionOpenRequest }) => Promise<unknown>;

function openRequest(): PluginSessionOpenRequest {
  return {
    agentId: "agent-123",
    workspaceId: "workspace-456",
    provider: "claude",
    cwd: "/projects/shop",
    reason: "create",
    purpose: "interactive",
    title: "Workspace notes",
    background: false,
    labels: {},
    metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    appendSystemPrompt: ["Follow the team guide."],
    tools: [],
    env: {},
    mcpServers: {},
  };
}

function fakeServer() {
  const hooks = new Map<string, Hook>();
  const server = {
    addHook(name: string, handler: Hook) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  } as unknown as Parameters<typeof registerInjection>[0];
  return { hooks, server };
}

test("the instructions follow whatever the agent already carries, and the request is not mutated", () => {
  const request = openRequest();
  const result = withInstructions(request);
  assert.deepEqual(result.appendSystemPrompt, ["Follow the team guide.", SYSTEM_PROMPT]);
  assert.deepEqual(request.appendSystemPrompt, ["Follow the team guide."]);
  // A request with no instructions of its own gets the prompt alone.
  const bare = openRequest();
  delete bare.appendSystemPrompt;
  assert.deepEqual(withInstructions(bare).appendSystemPrompt, [SYSTEM_PROMPT]);
});

test("a request that already carries the instructions keeps them once", () => {
  const request = withInstructions(openRequest());
  assert.equal(withInstructions(request), request);
});

test("a provider that ignores appended instructions is left alone", () => {
  const capable = openRequest();
  const request = { ...capable, capabilities: { ...capable.capabilities, appendSystemPrompt: false } };
  assert.equal(withInstructions(request), request);
  // A daemon too old to say (no capabilities at all) is told anyway; it ignores what it cannot use.
  const older = { ...openRequest(), capabilities: undefined } as unknown as PluginSessionOpenRequest;
  assert.deepEqual(withInstructions(older).appendSystemPrompt, ["Follow the team guide.", SYSTEM_PROMPT]);
});

test("the hook appends while enabled and leaves the request alone while not", async () => {
  const { hooks, server } = fakeServer();
  let enabled = true;
  const cleanup = registerInjection(server, () => enabled);
  const open = hooks.get("agent.open.before");
  assert.ok(open, "the hook is registered under agent.open.before");

  const request = openRequest();
  assert.deepEqual(await open({ request }), withInstructions(request));

  enabled = false;
  assert.equal(await open({ request }), undefined, "nothing is appended while the setting is off");

  // The setting is read per open, so the page takes effect without a reload.
  enabled = true;
  assert.deepEqual(await open({ request }), withInstructions(request));

  cleanup();
  assert.equal(hooks.size, 0, "cleanup removes the hook");
});

test("the setting may be read asynchronously", async () => {
  const { hooks, server } = fakeServer();
  registerInjection(server, async () => true);
  const result = (await hooks.get("agent.open.before")!({ request: openRequest() })) as PluginSessionOpenRequest;
  assert.deepEqual(result.appendSystemPrompt, ["Follow the team guide.", SYSTEM_PROMPT]);
});
