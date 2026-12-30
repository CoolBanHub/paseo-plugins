import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { WorkspaceRowBadgeTone } from "@getpaseo/plugin/client/ui";

/**
 * What the tally reads off an agent. Narrowed from the snapshot so the tests
 * need not build a whole one.
 */
export type AgentStatusFields = Pick<
  PluginAgentSnapshot,
  "status" | "requiresAttention" | "attentionReason" | "background"
>;

/** The states worth a badge, in the order the row draws them. */
export type AgentBucket = "running" | "unread" | "waiting" | "error";

/** How many of a workspace's agents sit in each state. `total` counts them all. */
export interface AgentTally {
  total: number;
  running: number;
  unread: number;
  waiting: number;
  error: number;
}

/** One badge to draw on a workspace row. */
export interface AgentBadge {
  bucket: AgentBucket;
  /** A Lucide icon name as the host's catalog spells it: PascalCase. */
  icon: string;
  /** The count, as the row shows it. */
  label: string;
  tone: WorkspaceRowBadgeTone;
  /** What a screen reader says, such as 运行中 2. */
  accessibilityLabel: string;
}

/** Below this many agents a workspace's own status already says it; the row gets no badge. */
export const SHOWS_FROM = 2;

/**
 * The agents a workspace's badges speak for: every session the user can open
 * from its tabs. One a subagent started with create_agent has a tab of its own
 * there, and a closed session is still one of its tabs. A background helper is
 * hidden from tabs and lists by the host, so it is left out.
 */
export function isCounted(agent: AgentStatusFields): boolean {
  return !agent.background;
}

/**
 * Where an agent sits, by the most urgent thing true of it, or null when there
 * is nothing to say: it is settled and the user has seen it.
 *
 * The host marks an agent `finished` when a turn ends and clears it when the
 * user looks in, so that is the one state the user cannot get from the row's
 * own indicator: it is what finished that nobody has read yet. The same mark
 * lives on a closed session, so a finish nobody read survives a restart.
 */
export function bucketOf(agent: AgentStatusFields): AgentBucket | null {
  if (!isCounted(agent)) return null;
  if (agent.status === "error") return "error";
  if (agent.requiresAttention && agent.attentionReason === "error") return "error";
  if (agent.requiresAttention && agent.attentionReason === "permission") return "waiting";
  if (agent.requiresAttention && agent.attentionReason === "finished") return "unread";
  if (agent.status === "running" || agent.status === "initializing") return "running";
  return null;
}

/** The badges in the order the row draws them. A state with no agent gets none. */
const BUCKETS: readonly {
  bucket: AgentBucket;
  name: string;
  icon: string;
  tone: WorkspaceRowBadgeTone;
}[] = [
  { bucket: "running", name: "运行中", icon: "LoaderCircle", tone: "info" },
  { bucket: "unread", name: "待查看", icon: "CircleCheck", tone: "success" },
  { bucket: "waiting", name: "待处理", icon: "Hourglass", tone: "warning" },
  { bucket: "error", name: "出错", icon: "CircleAlert", tone: "danger" },
];

/** Which badges a workspace's row shows for its agents; none when there is nothing to say. */
export function badgesOf(tally: AgentTally): AgentBadge[] {
  if (tally.total < SHOWS_FROM) return [];
  const badges: AgentBadge[] = [];
  for (const { bucket, name, icon, tone } of BUCKETS) {
    const count = tally[bucket];
    if (count === 0) continue;
    badges.push({ bucket, icon, tone, label: String(count), accessibilityLabel: `${name} ${count}` });
  }
  return badges;
}
