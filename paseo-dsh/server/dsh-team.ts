import type { AcpVendorUpdate } from "@getpaseo/plugin/server/acp";
import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";

/**
 * dsh Agent Teams: the task fold and presentation the live connector and
 * history replay share. dsh stores every task revision as a `team/task`
 * event in the root session's log, so both paths fold the same snapshots:
 * live from the bridge's mirror, on reopen from the log itself.
 */

export interface DshTeamTask {
  id: string;
  revision: number;
  subject: string;
  description: string;
  status: "pending" | "in_progress" | "completed" | "deleted";
  ownerId?: string;
  ownerName?: string;
  blockedBy: string[];
  writeScopes: string[];
}

/** Tasks by id in creation order; deleted tasks leave the board. */
export type DshTeamBoard = Map<string, DshTeamTask>;

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** Read one dsh task snapshot (`team/task` data, or a `listTasks` row). */
export function parseTeamTask(value: unknown): DshTeamTask | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const task = value as Record<string, unknown>;
  if (typeof task.id !== "string" || !task.id) return undefined;
  const status = task.status === "in_progress" || task.status === "completed" || task.status === "deleted"
    ? task.status
    : "pending";
  return {
    id: task.id,
    revision: typeof task.revision === "number" ? task.revision : 0,
    subject: typeof task.subject === "string" ? task.subject : "",
    description: typeof task.description === "string" ? task.description : "",
    status,
    ...(typeof task.ownerId === "string" ? { ownerId: task.ownerId } : {}),
    ...(typeof task.ownerName === "string" ? { ownerName: task.ownerName } : {}),
    blockedBy: strings(task.blockedBy),
    writeScopes: strings(task.writeScopes),
  };
}

/**
 * Fold one task revision into the board. Revisions arrive in log order; an
 * older one (a re-read record) never replaces a newer state.
 */
export function foldTeamTask(board: DshTeamBoard, task: DshTeamTask): void {
  const known = board.get(task.id);
  if (known && known.revision > task.revision) return;
  if (task.status === "deleted") board.delete(task.id);
  else board.set(task.id, task);
}

const BOARD_ROW_ID = "dsh:team-board";
const BOARD_TEXT_MAX = 4000;
const SUBJECT_MAX = 120;

function statusMark(status: DshTeamTask["status"]): string {
  if (status === "pending") return "○";
  // A deleted task never renders; it has already left the board.
  return status === "completed" ? "✓" : "●";
}

function taskLine(task: DshTeamTask, single: boolean): string {
  const subject = task.subject.length > SUBJECT_MAX ? `${task.subject.slice(0, SUBJECT_MAX)}…` : task.subject;
  const line = `${statusMark(task.status)} ${task.id} ${subject || "（无标题）"}`;
  if (task.status === "completed") return line;
  // A claimed task's blockers are complete by definition; only a pending
  // task waits on something.
  const waiting = task.status === "pending" && task.blockedBy.length ? `（等待 ${task.blockedBy.join("、")}）` : "";
  const owner = task.ownerName ?? task.ownerId;
  const scopes = task.writeScopes.length ? `写入 ${task.writeScopes.join("、")}` : "";
  if (single) return [line + waiting, owner ? ` — ${owner}` : "", scopes ? ` · ${scopes}` : ""].join("");
  return [
    line + waiting,
    owner ? `    负责人 ${owner}` : "",
    scopes ? `    ${scopes}` : "",
  ].filter(Boolean).join("\n");
}

/** The shared task board as one stable row that each change replaces. */
export function teamBoardItem(tasks: readonly DshTeamTask[]): ProviderTimelineItem {
  const done = tasks.filter((task) => task.status === "completed").length;
  const text = tasks.length
    ? tasks.map((task) => taskLine(task, tasks.length === 1)).join("\n")
    : "暂无任务";
  // The row settles once nothing is left to do, including an emptied board.
  return {
    type: "tool_call",
    id: BOARD_ROW_ID,
    callId: BOARD_ROW_ID,
    name: "Team",
    status: done === tasks.length ? "completed" : "running",
    error: null,
    detail: {
      type: "plain_text",
      label: tasks.length ? `任务板 · ${done}/${tasks.length} 完成` : "任务板",
      text: text.length > BOARD_TEXT_MAX ? `${text.slice(0, BOARD_TEXT_MAX)}…` : text,
      icon: "bot",
    },
  };
}

/** One change of the board's tasks; an empty board clears the row. */
export function teamBoardUpdate(tasks: readonly DshTeamTask[]): AcpVendorUpdate[] {
  return [{ type: "timeline", item: teamBoardItem(tasks) }];
}

/**
 * A saved Team selection (`team/mode`). dsh appends one event per change,
 * so `seq` keeps each toggle its own row, live and on replay alike.
 */
export function teamModeUpdate(sessionId: string, enabled: boolean, seq?: number): AcpVendorUpdate[] {
  return [{
    type: "notice",
    notice: {
      id: `dsh:team-mode:${sessionId}${seq !== undefined ? `:${seq}` : ""}`,
      severity: "info",
      title: "智能体团队",
      description: enabled
        ? "已开启：主会话与子代理共享任务板协作"
        : "已关闭：保留已有任务和子代理，后续步骤不再提供团队工具",
    },
  }];
}
