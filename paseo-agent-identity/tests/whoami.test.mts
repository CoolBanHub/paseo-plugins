import test from "node:test";
import assert from "node:assert/strict";
import type { PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { registerWhoami, whoamiAnswer, whoamiTool, withWhoami } from "../server/whoami.ts";

const agent: PluginHookAgent = {
  id: "agent-123",
  workspaceId: "workspace-456",
  parentAgentId: null,
  provider: "zcode",
  cwd: "/projects/shop",
  title: "Workspace notes",
  background: false,
  metadata: {},
};

function openRequest(): PluginSessionOpenRequest {
  return {
    agentId: agent.id,
    workspaceId: agent.workspaceId,
    provider: agent.provider,
    cwd: agent.cwd,
    reason: "create",
    purpose: "interactive",
    title: agent.title,
    background: false,
    labels: {},
    metadata: {},
    appendSystemPrompt: ["Follow the team guide."],
    tools: [],
    env: { PASEO_AGENT_ID: agent.id },
    mcpServers: {},
  };
}

test("the open hook attaches the tool and changes nothing else", async () => {
  const hooks = new Map<string, (payload: unknown) => Promise<unknown>>();
  const server = {
    addHook(name: string, handler: (payload: unknown) => Promise<unknown>) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  } as unknown as Parameters<typeof registerWhoami>[0];

  const cleanup = registerWhoami(server);
  const open = hooks.get("agent.open.before");
  assert.ok(open, "the hook is registered");
  try {
    const request = openRequest();
    const result = (await open({ request })) as PluginSessionOpenRequest;
    assert.deepEqual(result, { ...request, tools: [whoamiTool] });
    assert.equal(request.tools.length, 0, "the incoming request is not mutated");

    // Attaching twice keeps one copy, as a request that already carries the tool shows.
    assert.equal((await open({ request: result })) as PluginSessionOpenRequest, result);
  } finally {
    cleanup();
  }
});

test("the tool answers with the calling agent's identity", async () => {
  assert.equal(whoamiTool.name, "agent_whoami");
  const result = await whoamiTool.execute({}, { agent, paseo: {} as never, signal: new AbortController().signal });
  assert.deepEqual(result.structuredContent, whoamiAnswer(agent));
  assert.deepEqual(JSON.parse(result.text ?? ""), {
    id: "agent-123",
    workspaceId: "workspace-456",
    parentAgentId: null,
    provider: "zcode",
    cwd: "/projects/shop",
    title: "Workspace notes",
  });
  assert.equal(result.isError, undefined);
});

test("a child agent is told apart by its parent", () => {
  const child = whoamiAnswer({ ...agent, id: "agent-child", parentAgentId: "agent-123", title: null });
  assert.deepEqual(child, {
    id: "agent-child",
    workspaceId: "workspace-456",
    parentAgentId: "agent-123",
    provider: "zcode",
    cwd: "/projects/shop",
    title: null,
  });
  assert.equal(withWhoami(openRequest()).tools[0], whoamiTool);
});
