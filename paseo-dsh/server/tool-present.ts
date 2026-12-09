import type { AcpTransformer, AcpVendorUpdate } from "@getpaseo/plugin/server/acp";
import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { dshImageItems, parseToolImages, type DshToolImage } from "./tool-images.ts";

/**
 * Presentation of dsh tool calls on Paseo's timeline.
 *
 * dsh's ACP bridge reports every standard tool call with `kind: "other"`,
 * so Paseo's ACP adapter falls back to an opaque "unknown" row: the title
 * is the bare tool name and the model's output (sent as ACP `content`, not
 * `rawOutput`) never reaches the card. The connector re-emits the same
 * tool lifecycle as `dsh/tool/*` vendor notifications, and the transformer
 * below maps it onto the structured Shell / Read / Edit / Search / Fetch
 * rows the ZCode provider uses. The PTC path uses the same mapping for the
 * sub-calls it mirrors out of dsh (see ptc-present.ts). Images a tool
 * returned, which no tool row can hold, each become a plugin row after it
 * (see tool-images.ts).
 */

export const DSH_TOOL_CALL_METHOD = "dsh/tool/call";
export const DSH_TOOL_RESULT_METHOD = "dsh/tool/result";

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function plain(
  label: string,
  body?: string,
  icon?: Extract<ProviderToolCallDetail, { type: "plain_text" }>["icon"],
): ProviderToolCallDetail {
  return { type: "plain_text", label, ...(body ? { text: body.slice(0, 4000) } : {}), ...(icon ? { icon } : {}) };
}

function mcpDetail(name: string, input: Record<string, unknown>): ProviderToolCallDetail | undefined {
  if (!name.startsWith("mcp__")) return undefined;
  const rest = name.slice("mcp__".length);
  const separator = rest.indexOf("__");
  if (separator <= 0 || separator >= rest.length - 2) return plain(name, undefined, "wrench");
  const server = rest.slice(0, separator);
  const tool = rest.slice(separator + 2);
  const args = Object.keys(input).length ? JSON.stringify(input, null, 2) : undefined;
  return plain(`${server} · ${tool}`, args, "wrench");
}

/** dsh's `team_task_update` actions, named as the row label spells them. */
const TEAM_TASK_ACTIONS: Record<string, string> = {
  claim: "认领",
  release: "释放",
  edit: "编辑",
  set_dependencies: "调整依赖",
  complete: "完成",
  reopen: "重开",
  reassign: "改派",
  delete: "删除",
};

/**
 * Map one dsh tool invocation to Paseo's structured tool-call detail, the
 * same mapping the ZCode provider uses so rows render identically across
 * providers. dsh tools take snake_case arguments.
 */
export function dshToolDetail(name: string, args: Record<string, unknown> | undefined): ProviderToolCallDetail {
  const input = args ?? {};
  switch (name) {
    case "bash":
    case "pwsh":
    case "shell":
      return { type: "shell", command: text(input.command) ?? "" };
    case "read":
    case "read_image":
      return { type: "read", filePath: text(input.file_path ?? input.path) ?? "" };
    case "edit":
      return {
        type: "edit",
        filePath: text(input.file_path ?? input.path) ?? "",
        oldString: text(input.old_string),
        newString: text(input.new_string),
      };
    case "write":
      return {
        type: "write",
        filePath: text(input.file_path ?? input.path) ?? "",
        content: text(input.content) ?? "",
      };
    case "glob":
    case "grep":
      return {
        type: "search",
        query: text(input.pattern ?? input.query) ?? "",
        toolName: name === "glob" ? "glob" : "grep",
      };
    case "web_search":
      return { type: "search", query: text(input.query ?? input.keywords) ?? "", toolName: "web_search" };
    case "web_fetch":
    case "web":
      return { type: "fetch", url: text(input.url) ?? "" };
    case "run_code":
      // Fallback row for a PTC program that dispatched no tools: the
      // description labels it and the code stands in for its activity.
      return {
        type: "plain_text",
        label: text(input.description) ?? "Run code",
        text: text(input.code)?.slice(0, 4000),
        icon: "square_terminal",
      };
    case "subagent":
    case "subagent_fork":
      return {
        type: "sub_agent",
        subAgentType: text(input.type ?? input.subagent_type),
        description: text(input.description),
        log: "",
      };
    case "exit_plan_mode":
      return plain("Plan review", text(input.plan), "sparkles");
    case "create_goal":
    case "update_goal":
    case "get_goal":
      return plain(
        "Goal",
        text(input.objective) ?? text(input.description) ?? text(input.goal),
        "sparkles",
      );
    case "working_directory":
      return plain("Working directory", text(input.cwd) ?? text(input.path), "square_terminal");
    case "skill":
      return plain(text(input.name) ? `Skill · ${input.name}` : "Skill", undefined, "sparkles");
    case "present": {
      const files = Array.isArray(input.files)
        ? input.files
          .map((file) => typeof file === "string" ? file : text((file as Record<string, unknown>)?.path))
          .filter((file): file is string => !!file)
        : [];
      return plain("Delivered files", files.join("\n"), "eye");
    }
    case "workflow": {
      const meta = input.meta && typeof input.meta === "object" && !Array.isArray(input.meta)
        ? input.meta as Record<string, unknown>
        : {};
      return plain(
        text(meta.name) ?? "Workflow",
        text(meta.description) ?? text(meta.whenToUse),
        "sparkles",
      );
    }
    case "job_list":
    case "job_output":
    case "job_kill":
      return plain(name, text(input.job_id), "square_terminal");
    // Agent Teams: the shared task tools and the teammate controls every
    // member has (dsh's tool-agent-team and tool-subagent-control).
    case "team_task_create":
      return plain("新建任务", [text(input.subject), text(input.description)].filter(Boolean).join("\n"), "bot");
    case "team_task_update": {
      const action = TEAM_TASK_ACTIONS[text(input.action) ?? ""] ?? text(input.action) ?? "更新";
      const blockers = Array.isArray(input.blocked_by) && input.blocked_by.length
        ? `依赖 ${input.blocked_by.join("、")}`
        : undefined;
      return plain(`更新任务 · ${action}`, [
        text(input.task_id),
        text(input.owner) ? `改派给 ${text(input.owner)}` : undefined,
        blockers,
        text(input.subject),
      ].filter(Boolean).join(" · "), "bot");
    }
    case "team_task_list": {
      const filters = [
        text(input.status),
        input.unowned === true ? "未分配" : text(input.owner),
        input.ready === undefined ? undefined : input.ready === true ? "可认领" : "不可认领",
      ].filter(Boolean);
      return plain("任务列表", filters.join(" · "), "bot");
    }
    case "team_task_get":
      return plain("任务详情", text(input.task_id), "bot");
    case "send_message":
      return plain(`发消息给 ${text(input.agent) ?? text(input.agent_id) ?? "队友"}`, text(input.message), "bot");
    case "list_agents":
      return plain("队友列表", undefined, "bot");
    case "interrupt_agent":
      return plain(`中断 ${text(input.agent) ?? text(input.agent_id) ?? "队友"}`, undefined, "bot");
    case "wait_agent": {
      const timeout = typeof input.timeout_ms === "number" && input.timeout_ms > 0
        ? `最多等 ${Math.round(input.timeout_ms / 1000)} 秒`
        : undefined;
      return plain("等待队友消息", timeout, "bot");
    }
    case "ask_user_question": {
      const first = Array.isArray(input.questions)
        ? input.questions.find((question): question is Record<string, unknown> =>
          !!question && typeof question === "object",
        )
        : undefined;
      return { type: "plain_text", label: text(first?.header) ?? text(input.description) ?? name };
    }
    default:
      return mcpDetail(name, input) ?? { type: "plain_text", label: text(input.description) ?? name };
  }
}

/** Attach a finished sub-call's output where Paseo's row detail expects it. */
export function dshToolDetailWithOutput(detail: ProviderToolCallDetail, output: string): ProviderToolCallDetail {
  switch (detail.type) {
    case "shell":
      return { ...detail, output: output.slice(0, 8000) };
    case "read":
      return { ...detail, content: output.slice(0, 8000) };
    case "search":
      return { ...detail, content: output.slice(0, 4000) };
    case "fetch":
      return { ...detail, result: output.slice(0, 4000) };
    case "plain_text":
      // Keep a non-empty detail text (e.g. the run_code fallback's program)
      // unless the call produced output worth showing instead.
      return output ? { ...detail, text: output.slice(0, 4000) } : detail;
    default:
      return detail;
  }
}

/**
 * dsh's todo_write mirrors Paseo's native todo timeline item. The first
 * completed call renders the list; later calls update the same item id.
 */
export function dshTodoItem(args: Record<string, unknown> | undefined, sessionId: string): ProviderTimelineItem | undefined {
  const todos = Array.isArray(args?.todos)
    ? args.todos.filter((todo): todo is Record<string, unknown> => !!todo && typeof todo === "object")
    : [];
  if (!todos.length) return undefined;
  return {
    type: "todo",
    id: `dsh:${sessionId}:todos`,
    items: todos.map((todo, index) => {
      const status = todo.status === "in_progress" || todo.status === "pending" || todo.status === "completed"
        ? todo.status
        : "pending";
      return {
        id: String(index),
        text: text(todo.content) ?? text(todo.subject) ?? "",
        status,
        completed: status === "completed",
      };
    }),
  };
}

function isTodoTool(name: string): boolean {
  return name.trim().replace(/[.\s-]+/g, "_").toLowerCase() === "todo_write";
}

export interface DshToolRecordParams {
  callId: string;
  name: string;
  arguments?: Record<string, unknown>;
  status?: string;
  isError?: boolean;
  output?: string;
  /** The images the call returned, which follow its row as plugin rows. */
  images?: DshToolImage[];
  /** The file the call read, as an absolute path once the session's working directory is known. */
  file?: string;
}

/** Reject records that lack the fields the timeline rows need. */
function parseToolParams(params: unknown): DshToolRecordParams | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
  const record = params as Record<string, unknown>;
  if (typeof record.callId !== "string" || typeof record.name !== "string") return undefined;
  return {
    callId: record.callId,
    name: record.name,
    arguments: record.arguments && typeof record.arguments === "object" && !Array.isArray(record.arguments)
      ? record.arguments as Record<string, unknown>
      : undefined,
    status: text(record.status),
    isError: record.isError === true,
    output: text(record.output),
    images: parseToolImages(record.images),
    file: text(record.file),
  };
}

/**
 * Build the timeline updates for one standard dsh tool lifecycle. Call
 * records open a running row; result records settle it and attach the
 * output. A successful todo_write renders only the native todo list (the
 * generic ACP row it replaces did the same); a failed one stays a tool row
 * so the error remains visible.
 */
export function dshToolTimelineUpdates(
  method: string,
  params: unknown,
  sessionId: string,
): AcpVendorUpdate[] | null {
  if (method !== DSH_TOOL_CALL_METHOD && method !== DSH_TOOL_RESULT_METHOD) return null;
  const record = parseToolParams(params);
  if (!record) return null;
  const detail = dshToolDetail(record.name, record.arguments);
  if (method === DSH_TOOL_CALL_METHOD) {
    if (isTodoTool(record.name)) return [];
    return [{
      type: "timeline",
      item: {
        type: "tool_call",
        id: record.callId,
        callId: record.callId,
        name: record.name,
        status: "running",
        error: null,
        detail,
      },
    }];
  }
  const output = record.output ?? "";
  const failed = record.isError || record.status === "failed";
  const completed = !failed && (record.status === undefined || record.status === "completed");
  if (!failed && isTodoTool(record.name)) {
    const todo = dshTodoItem(record.arguments, sessionId);
    return todo ? [{ type: "timeline", item: todo }] : [];
  }
  const finalDetail = output ? dshToolDetailWithOutput(detail, output) : detail;
  let settledItem: ProviderTimelineItem;
  if (failed) {
    settledItem = {
      type: "tool_call",
      id: record.callId,
      callId: record.callId,
      name: record.name,
      status: "failed",
      error: output || `${record.name} failed`,
      detail: finalDetail,
    };
  } else if (!completed) {
    settledItem = {
      type: "tool_call",
      id: record.callId,
      callId: record.callId,
      name: record.name,
      status: "running",
      error: null,
      detail: finalDetail,
    };
  } else {
    settledItem = {
      type: "tool_call",
      id: record.callId,
      callId: record.callId,
      name: record.name,
      status: "completed",
      error: null,
      detail: finalDetail,
    };
    // Images belong to a finished call: a row that is still running has
    // not reported its result yet.
    return [
      { type: "timeline", item: settledItem },
      ...dshImageItems(record.callId, record.name, record.file, record.images)
        .map((item): AcpVendorUpdate => ({ type: "timeline", item })),
    ];
  }
  return [{ type: "timeline", item: settledItem }];
}

/** ACP transformer for the standard tool lifecycle emitted by the connector. */
export const dshToolTransformer: AcpTransformer = {
  notification(notification, context) {
    return dshToolTimelineUpdates(notification.method, notification.params, context.sessionId);
  },
};
