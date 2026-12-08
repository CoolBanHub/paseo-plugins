import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FailoverSettingsScreen } from "./client/FailoverSettingsScreen";
import { UsageSettingsScreen } from "./client/UsageSettingsScreen";

// The ZCode integration is a native provider: sessions appear alongside
// Claude Code and Codex. The client UI is two settings screens: which
// coding-plan accounts Paseo's usage view shows, and the switch for moving a
// session to another account when its allowance runs out.
export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "zcode-usage",
    title: "ZCode 用量显示",
    icon: "Gauge",
    Component: UsageSettingsScreen,
  });
  const removeFailover = client.addSettingsScreen({
    id: "zcode-failover",
    title: "ZCode 账号切换",
    icon: "Repeat",
    Component: FailoverSettingsScreen,
  });

  return () => {
    removeFailover();
    removeSettings();
  };
}
