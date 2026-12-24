import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SettingsScreen } from "./client/SettingsScreen";
import { TokenUsageItem } from "./client/TokenUsageItem";
import {
  TOKEN_USAGE_ITEM_KIND,
  TOKEN_USAGE_ITEM_VERSION,
  tokenUsageItemDataSchema,
} from "./shared/usage";

// Claude Code and Codex are Paseo's own providers, so this plugin adds no
// session of its own. Its client UI is one Settings page — whether sessions of
// each provider get token usage rows — and the row itself, drawn in the
// timeline of a Claude Code or Codex session after each model request.
export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "token-usage",
    title: "Token 用量",
    icon: "Coins",
    Component: SettingsScreen,
  });
  const removeRows = client.addTimelineRenderer({
    kind: TOKEN_USAGE_ITEM_KIND,
    version: TOKEN_USAGE_ITEM_VERSION,
    schema: tokenUsageItemDataSchema,
    Component: TokenUsageItem,
  });

  return () => {
    removeRows();
    removeSettings();
  };
}
