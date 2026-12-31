import {
  defineAgentTool,
  type PluginHookAgent,
  type PluginServerContext,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";

/** What an agent learns about itself: the fields other Paseo tools address it by. */
export type WhoamiAnswer = Pick<
  PluginHookAgent,
  "id" | "workspaceId" | "parentAgentId" | "provider" | "cwd" | "title"
>;

export function whoamiAnswer(agent: PluginHookAgent): WhoamiAnswer {
  return {
    id: agent.id,
    workspaceId: agent.workspaceId,
    parentAgentId: agent.parentAgentId,
    provider: agent.provider,
    cwd: agent.cwd,
    title: agent.title,
  };
}

export const whoamiTool = defineAgentTool({
  name: "agent_whoami",
  title: "Who am I in Paseo",
  description:
    "Returns the calling agent's own Paseo identity: id (the agentId other agents address it by), " +
    "workspaceId, parentAgentId, provider, cwd and title. Call it whenever you need your own Paseo " +
    "agent ID, for example to register in a shared roster or to tell another agent where to reply.",
  input: z.object({}),
  execute(_input, { agent }) {
    const answer = whoamiAnswer(agent);
    return { structuredContent: answer, text: JSON.stringify(answer) };
  },
});

/** The open request with the tool attached; everything else passes through unchanged. */
export function withWhoami(request: PluginSessionOpenRequest): PluginSessionOpenRequest {
  if (request.tools.some((tool) => tool.name === whoamiTool.name)) return request;
  return { ...request, tools: [...request.tools, whoamiTool] };
}

/** Hooks the tool into every agent open; the remover is the entry's cleanup. */
export function registerWhoami(server: Pick<PluginServerContext, "addHook">) {
  // Every open (create, resume, refresh, import) offers the agent its identity.
  return server.addHook("agent.open.before", async ({ request }) => withWhoami(request));
}
