import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { useAgents } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { badgesOf, bucketOf, isCounted, type AgentBucket, type AgentTally } from "./status";

/**
 * How a workspace's agents are doing, read from what the app already holds.
 * `useAgents` hands back refs rather than snapshots, so each state is counted
 * as the length of its own query. The queries share one store subscription and
 * keep their result while nothing changed.
 */
function useAgentTally(hostId: string, workspaceId: string): AgentTally {
  const hosts = [hostId];
  const counted = (agent: PluginAgentSnapshot) => agent.workspaceId === workspaceId && isCounted(agent);
  const inBucket =
    (bucket: AgentBucket) =>
    (agent: PluginAgentSnapshot): boolean =>
      counted(agent) && bucketOf(agent) === bucket;
  const total = useAgents({ hosts, where: counted });
  const running = useAgents({ hosts, where: inBucket("running") });
  const unread = useAgents({ hosts, where: inBucket("unread") });
  const waiting = useAgents({ hosts, where: inBucket("waiting") });
  const error = useAgents({ hosts, where: inBucket("error") });
  return {
    total: total.length,
    running: running.length,
    unread: unread.length,
    waiting: waiting.length,
    error: error.length,
  };
}

/**
 * The badges on one workspace's row: a count per agent state, drawn beside the
 * host, branch and checks the row already shows. Nothing on a workspace with
 * fewer than two agents, whose own status already says how they are doing.
 * Each badge goes straight onto the row's line, so the row's own spacing
 * separates them.
 */
export function AgentStatusBadges({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const badges = badgesOf(useAgentTally(host.id, workspaceId));
  if (badges.length === 0) return null;
  return (
    <>
      {badges.map((badge) => (
        <WorkspaceRowBadge
          key={badge.bucket}
          icon={badge.icon}
          label={badge.label}
          tone={badge.tone}
          accessibilityLabel={badge.accessibilityLabel}
        />
      ))}
    </>
  );
}
