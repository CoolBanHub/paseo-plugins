import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { SYSTEM_PROMPT } from "../shared/protocol.ts";

/**
 * How a session learns the `paseo-ui` fence: its open request leaves this
 * plugin with the format instructions appended to its system prompt. The
 * instructions are not saved on the agent, so each open appends them again.
 */

/** The open request with the instructions appended, or as it came when they do not apply. */
export function withInstructions(request: PluginSessionOpenRequest, prompt: string = SYSTEM_PROMPT): PluginSessionOpenRequest {
  // A provider that ignores appended instructions is left alone.
  if (request.capabilities?.appendSystemPrompt === false) return request;
  const existing = request.appendSystemPrompt ?? [];
  // An open that already carries the instructions keeps them once.
  if (existing.includes(prompt)) return request;
  return { ...request, appendSystemPrompt: [...existing, prompt] };
}

/**
 * Appends the instructions to every session opened while `enabled` resolves
 * true. `enabled` is read per open, so the settings page takes effect
 * without a reload.
 */
export function registerInjection(server: Pick<PluginServerContext, "addHook">, enabled: () => boolean | Promise<boolean>) {
  return server.addHook("agent.open.before", async ({ request }) => (await enabled()) ? withInstructions(request) : undefined);
}
