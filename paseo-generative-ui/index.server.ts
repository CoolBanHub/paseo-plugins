import type { PluginServerContext } from "@getpaseo/plugin/server";
import { DEFAULT_SETTINGS, listGenerativeUiSettingsRpc, saveGenerativeUiSettingsRpc } from "./shared/settings";
import { readWidgetStateRpc, writeWidgetStateRpc } from "./shared/state";
import { registerInjection } from "./server/inject";
import { readSettings, writeSettings } from "./server/settings-store";
import { readWidgetState, stateBytes, writeWidgetState } from "./server/state-store";
import { MAX_STATE_BYTES } from "./shared/protocol";

// The daemon side of generative UI does two things. It tells each session
// opened on this host about the `paseo-ui` fence, and it keeps what widgets
// remember between renders. The widgets themselves are drawn by the client
// from the text of the agent's reply; nothing about them crosses this side.

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function contribute(server: PluginServerContext) {
  const removeHook = registerInjection(server, async () => readSettings().injectPrompt);

  server.handle(listGenerativeUiSettingsRpc, async () => {
    try {
      return { ok: true, error: null, settings: readSettings() };
    } catch (error) {
      return { ok: false, error: reason(error), settings: { ...DEFAULT_SETTINGS } };
    }
  });

  server.handle(saveGenerativeUiSettingsRpc, async (input) => {
    try {
      return { ok: true, error: null, settings: await writeSettings(input) };
    } catch (error) {
      return { ok: false, error: reason(error), settings: readSettings() };
    }
  });

  server.handle(readWidgetStateRpc, async ({ key }) => {
    try {
      return { ok: true, error: null, state: readWidgetState(key) };
    } catch (error) {
      return { ok: false, error: reason(error), state: null };
    }
  });

  server.handle(writeWidgetStateRpc, async ({ key, state }) => {
    // The size is refused here, in one place the client and its tests share.
    if (stateBytes(state) > MAX_STATE_BYTES) {
      return { ok: false, error: `界面状态没有保存：太大（最多 ${MAX_STATE_BYTES / 1024} KiB）` };
    }
    try {
      await writeWidgetState(key, state);
      return { ok: true, error: null };
    } catch (error) {
      return { ok: false, error: `界面状态没有保存：${reason(error)}` };
    }
  });

  return () => removeHook();
}
