import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { deleteProviderRpc, fetchModelsRpc, listProvidersRpc, saveProviderRpc, testModelRpc } from "./shared/contracts.ts";
import type { ProviderInput, ProviderView } from "./shared/contracts.ts";
import { createBridge } from "./server/bridge.ts";
import { fetchVendorModels } from "./server/fetch-models.ts";
import { testVendorModel } from "./server/test-model.ts";
import { claudeSessionEnv, envOverlay, MODEL_SELECTED_ENV, resolveProviderEnv, sessionModels, takeSelectedMarker } from "./server/session.ts";
import { createSessionSettings } from "./server/session-settings.ts";
import { syncClaudeModels, type ProviderApi } from "./server/sync.ts";
import { createModelRegistry, ownsSessionModel, resolveEndpointApiKey } from "./server/store.ts";

/**
 * Paseo's API as a hook or handler is handed it. Taken off the SDK's own
 * context type: `@getpaseo/client` is the SDK's dependency, not this plugin's,
 * and is not there to import in a Git or npm installation.
 */
type PaseoApi = PluginHandlerContext["paseo"];

/**
 * Assembly: providers are configured through RPC from the settings screen,
 * their models join the built-in Claude provider's model picker, and Claude
 * sessions on one of them are routed through the plugin's loopback bridge.
 */

/** The agent's current model, for sessions reopened without our marker. */
async function readAgentModel(paseo: PaseoApi, agentId: string): Promise<string | null> {
  try {
    const result = await paseo.agents.ref(agentId).refresh();
    return result?.agent.model ?? null;
  } catch {
    return null;
  }
}

export default function contribute(server: PluginServerContext) {
  const registry = createModelRegistry();
  const bridge = createBridge({ registry });
  const sessionSettings = createSessionSettings({ root: registry.root });
  let lastPaseo: ProviderApi | undefined;
  // Menu entries live in daemon config and stay there across plugin reloads
  // and daemon restarts; one sync per plugin instance heals any drift (plus
  // every save re-syncs).
  let initialSyncDone = false;

  const syncMenu = async (): Promise<boolean> => {
    if (!lastPaseo) return false;
    try {
      await syncClaudeModels(lastPaseo, registry.menuModels());
      return true;
    } catch (error) {
      console.warn("[claude-models] 模型菜单同步失败", error);
      return false;
    }
  };
  const ensureSynced = async (paseo: ProviderApi): Promise<void> => {
    lastPaseo = paseo;
    if (initialSyncDone) return;
    initialSyncDone = await syncMenu();
  };

  const views = (providers: ProviderView[]) => ({ ok: true, error: null, providers });
  const safeViews = (): ProviderView[] => {
    try {
      return registry.views();
    } catch {
      return [];
    }
  };

  server.handle(listProvidersRpc, async (_input, context) => {
    await ensureSynced(context.paseo);
    try {
      return views(registry.views());
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), providers: [] };
    }
  });

  server.handle(saveProviderRpc, async (input: ProviderInput, context) => {
    await ensureSynced(context.paseo);
    try {
      await registry.save(input);
      await syncMenu();
      return views(registry.views());
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), providers: safeViews() };
    }
  });

  server.handle(deleteProviderRpc, async (input, context) => {
    await ensureSynced(context.paseo);
    try {
      await registry.remove(input.id);
      await syncMenu();
      return views(registry.views());
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), providers: safeViews() };
    }
  });

  // Model discovery for the settings screen: the key typed in the form wins,
  // else the provider's stored key — but only while baseUrl is unchanged.
  server.handle(fetchModelsRpc, async (input) => {
    try {
      const key = resolveEndpointApiKey(registry, input);
      const result = await fetchVendorModels({
        baseUrl: input.baseUrl,
        authHeader: input.authHeader,
        key,
      });
      return result.ok ? { ok: true, error: null, models: result.models } : { ok: false, error: result.error, models: [] };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), models: [] };
    }
  });

  // One minimal live request against a model, to verify the whole path.
  server.handle(testModelRpc, async (input) => {
    try {
      const key = resolveEndpointApiKey(registry, input);
      const result = await testVendorModel({
        baseUrl: input.baseUrl,
        protocol: input.protocol,
        authHeader: input.authHeader,
        key,
        model: input.model,
      });
      return result.ok
        ? { ok: true, error: null, latencyMs: result.latencyMs, reply: result.reply }
        : { ok: false, error: result.error };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // A new Claude session on one of our models: tell the session-open hook,
  // which has no model of its own, to put it on the bridge, and give the agent
  // the settings file the hook writes that route into.
  const removeCreate = server.addHook("agent.create.before", async ({ request }) => {
    if (request.config.internal) return;
    if (request.config.provider !== "claude") return;
    const model = request.config.model;
    if (typeof model === "string" && ownsSessionModel(registry, model)) {
      const attached = sessionSettings.attach(request.config, request.metadata);
      return { ...request, ...attached, env: { ...request.env, [MODEL_SELECTED_ENV]: model } };
    }
  });

  const removeSessionOpen = server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.provider !== "claude") return;
    // Any Claude session activity is a chance to heal the menu.
    void ensureSynced(context.paseo);
    const { env, selected } = takeSelectedMarker(request.env);
    const plain = { ...request, env };
    // History replays need no bridge and no key.
    if (request.purpose !== "interactive") return selected ? plain : undefined;
    const model = selected ?? (await readAgentModel(context.paseo, request.agentId));
    if (typeof model !== "string" || !ownsSessionModel(registry, model)) {
      // Reopened on an official Claude model ends the session's bridge route,
      // and its settings file goes back to the person's own settings.
      bridge.release(request.agentId);
      await sessionSettings.release(request.agentId, request.cwd, request.metadata);
      return selected ? plain : undefined;
    }
    const provider = registry.providerForModel(model);
    if (!provider) throw new Error("自定义模型不可用：Provider 未启用或 Key 缺失");
    try {
      const route = await bridge.openRoute(request.agentId, model);
      const apiKey = registry.apiKey(provider.id) ?? "";
      const env = claudeSessionEnv({
        address: route.address,
        capability: route.capability,
        models: sessionModels(provider),
        preferred: model,
        providerEnv: resolveProviderEnv(provider.env, apiKey),
        aliases: provider.aliasOverrides,
      }, plain.env);
      // Claude Code ranks settings files over the process environment, so what
      // the session sets for itself also goes into its flag-level settings file.
      const link = sessionSettings.linkOf(request.metadata);
      if (link) await sessionSettings.write(request.agentId, link, envOverlay(env, plain.env), request.cwd);
      return { ...plain, env };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[claude-models] 会话 ${request.agentId} 打开模型线路失败`, error);
      throw new Error(`自定义模型不可用：${message}`);
    }
  });

  // Off the bridge is off its settings file too: the capability leaves the
  // disk while the path Claude Code was started with keeps resolving.
  const removeClosed = server.addHook("agent.close.after", async (event) => {
    bridge.release(event.agent.id);
    await sessionSettings.release(event.agent.id, event.agent.cwd, event.agent.metadata);
  });
  const removeArchived = server.addHook("agent.archive.after", async (event) => {
    bridge.release(event.agent.id);
    await sessionSettings.release(event.agent.id, event.agent.cwd, event.agent.metadata);
  });
  // Any agent activity is a chance to heal the menu after a restart.
  const removeTurnStarted = server.addHook("agent.turn.before", async (event, context) => {
    if (event.agent.provider === "claude") void ensureSynced(context.paseo);
  });

  return async () => {
    removeCreate();
    removeSessionOpen();
    removeClosed();
    removeArchived();
    removeTurnStarted();
    // The menu entries stay in daemon config: wiping them on every plugin
    // stop (reload, daemon restart) left the picker empty until something
    // re-synced. Removing a provider re-syncs immediately; a disabled plugin
    // leaves inert entries behind (a session on one fails loudly).
    await bridge.close();
  };
}
