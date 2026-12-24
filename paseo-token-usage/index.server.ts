import type { PluginServerContext } from "@getpaseo/plugin/server";
import { checkTokenUsageRpc, listTokenUsageSettingsRpc, saveTokenUsageSettingsRpc } from "./shared/settings";
import { TokenUsage } from "./server/token-usage";

export default function contribute(server: PluginServerContext) {
  const usage = new TokenUsage();

  // A Claude Code or Codex session opens with a tap between Paseo and the provider's command.
  server.addHook("agent.open.before", async ({ request }, context) => {
    usage.rememberPaseo(context.paseo);
    const wrap = await usage.sessionWrap(request, context.paseo);
    // Everything else goes back as it came, other plugins' tools included.
    return wrap ? { ...request, wrap } : undefined;
  });

  // After a reload this is the first hook a running session meets, and it
  // hands over the API again before that session's next model request is reported.
  server.addHook("agent.turn.before", async (_payload, context) => {
    usage.rememberPaseo(context.paseo);
  });

  server.handle(listTokenUsageSettingsRpc, async () => {
    try {
      return { ok: true, error: null, settings: usage.settings() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), settings: usage.settings() };
    }
  });

  server.handle(saveTokenUsageSettingsRpc, async (input) => {
    try {
      return { ok: true, error: null, settings: await usage.saveSwitches(input) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), settings: usage.settings() };
    }
  });

  server.handle(checkTokenUsageRpc, async () => {
    try {
      await usage.start();
      return { ok: true, error: null, settings: usage.settings() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), settings: usage.settings() };
    }
  });

  void usage.start();

  return () => usage.stop();
}
