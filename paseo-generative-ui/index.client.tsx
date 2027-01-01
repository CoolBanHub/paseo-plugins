import type { PluginClientContext, PluginCodeBlockRenderInput } from "@getpaseo/plugin/client";
import { GenerativeUiBlock, WidgetPlaceholder } from "./client/GenerativeUiBlock";
import { SettingsScreen } from "./client/SettingsScreen";
import { parseWidget } from "./client/widget";
import { FENCE_LANGUAGE } from "./shared/protocol";

// Generative UI for every provider on this host. A session is told the format
// (the daemon side appends it to the system prompt), and a model that uses it
// writes a `paseo-ui` fenced block; the block is drawn in place as a sandboxed,
// interactive widget. The client is that one code block renderer and a
// settings page.

function renderBlock({ code, phase, closed, theme, ...context }: PluginCodeBlockRenderInput) {
  // Too large to run: the normal code block stays, so nothing the model wrote is hidden.
  if (!parseWidget(code)) return null;
  // A block still being written would jump as it grew: the frame waits for the closing fence.
  if (phase === "streaming" || !closed) return <WidgetPlaceholder theme={theme} />;
  // Outside an agent's conversation there is no one for a follow-up to reach.
  const agentId = "agentId" in context ? context.agentId : undefined;
  return <GenerativeUiBlock code={code} theme={theme} agentId={agentId} />;
}

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "generative-ui",
    title: "生成式 UI",
    icon: "Sparkles",
    Component: SettingsScreen,
  });
  // The manifest's app requirement keeps an app without this API from loading the plugin at all.
  if (!client.addCodeBlockRenderer) return removeSettings;
  const removeRenderer = client.addCodeBlockRenderer({
    id: "generative-ui",
    languages: [FENCE_LANGUAGE],
    render: renderBlock,
  });

  return () => {
    removeRenderer();
    removeSettings();
  };
}
