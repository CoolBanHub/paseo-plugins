import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AgentStatusBadges } from "./client/AgentStatusBadges";

// A workspace's own status follows its root agent, so a workspace with several
// agents says "running" while some of them finished long ago. This adds a count
// per agent state to the line under its title in the sidebar.
export default function contribute(client: PluginClientContext) {
  // Apps older than this API have no such method, and requirements.paseo cannot exclude them.
  if (!client.addWorkspaceRowBadgeItem) return () => {};
  return client.addWorkspaceRowBadgeItem({
    id: "agent-status",
    title: "Agent 状态",
    icon: "Bot",
    Component: AgentStatusBadges,
  });
}
