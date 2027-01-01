import { z } from "zod";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { browserJson, openBrowserPage, type BrowserState } from "../shared/open.ts";
import { HOST_AWAY_AFTER_SECONDS, hostIdleSeconds } from "./host-presence.ts";
import type { RemoteBrowserRuntime } from "./runtime.ts";
import { REMOTE_BROWSER_TOOL_NAME, remoteBrowserInstructions } from "./skill.ts";

export const remoteBrowserAgentInput = z.object({
  command: z.enum(["open", "status", "tools", "call", "close", "profiles"]),
  browser: z.enum(["dedicated", "existing", "ego", "ego-existing"]).optional(),
  profile: z.string().min(1).max(64).optional(),
  url: z.string().min(1).max(4096).optional(),
  connectionId: z.string().uuid().optional(),
  name: z.string().min(1).max(100).optional(),
  arguments: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type RemoteBrowserAgentInput = z.infer<typeof remoteBrowserAgentInput>;

const BROWSER_NAMES: Record<string, string> = {
  dedicated: "这台电脑的 Chrome",
  existing: "用户正在运行的 Chrome",
  demo: "独立演示浏览器",
  ego: "这台电脑的 Ego",
  "ego-existing": "正在运行的 Ego",
};
const NOT_OPEN =
  '远程浏览器还没有打开。运行 {"command":"open","url":"<网址>"} 打开这台电脑的 Chrome 并显示这个网页（保留登录、不需要确认）；用户点名身份时加 "profile"；用户要用自己正在开的 Chrome 时加 "browser":"existing"，并请用户在 Chrome 的提示里点允许';

const describe = (mode?: string | null, profile?: string | null) =>
  `${BROWSER_NAMES[mode || ""] || mode}${profile && (mode === "ego" || mode === "dedicated") ? `（身份：${profile}）` : ""}`;

export type RemoteBrowserAgentWait = {
  timeoutMs: number;
  intervalMs: number;
  idleSeconds?(): Promise<number | null>;
};

/** One `remote_browser` tool command from an AI session in `workspaceId`. */
export async function executeRemoteBrowserCommand(
  runtime: RemoteBrowserRuntime,
  workspaceId: string,
  raw: unknown,
  signal?: AbortSignal,
  wait: RemoteBrowserAgentWait = { timeoutMs: 60_000, intervalMs: 500 },
): Promise<Record<string, unknown>> {
  const input = remoteBrowserAgentInput.parse(raw);
  const current = runtime.currentLease();
  const mine = current?.workspaceId === workspaceId ? current : null;
  if (input.command === "profiles") {
    return {
      ...(await runtime.profiles()),
      message: '在 open 里用 "profile" 选身份；新名字会新建身份，网站需要用户在这台电脑的 Chrome 标签里登录一次',
    };
  }
  if (input.command === "close") {
    if (mine) await runtime.close(mine.id);
    return { closed: true, message: mine ? "已关闭远程浏览器" : "这个工作区没有打开远程浏览器" };
  }
  if (!current && input.command === "status") return { status: "not_open", connectionId: null, message: NOT_OPEN };
  if (!current && input.command !== "open") throw new Error(NOT_OPEN);

  // Adopting the lease keeps the browser after its panels close; another workspace's lease is refused here.
  const id = runtime.openForAgent(workspaceId);
  const json = browserJson((path, method, body, connectionId) =>
    runtime.request(id, path, method, body, connectionId, signal));

  if (input.command === "call") {
    if (!input.connectionId) throw new Error("call 需要 connectionId；先运行 status 或 open 取得当前连接");
    if (!input.name) throw new Error("call 需要 name；运行 tools 查看可用工具");
    return json("/tools/call", "POST", { name: input.name, arguments: input.arguments ?? {} }, input.connectionId) as Promise<Record<string, unknown>>;
  }
  if (input.command === "status") return json("/state") as Promise<Record<string, unknown>>;
  if (input.command === "tools") {
    const state = (await json("/state")) as BrowserState;
    return json("/tools", "GET", undefined, state.connectionId) as Promise<Record<string, unknown>>;
  }

  let state = (await json("/state")) as BrowserState;
  let requested: "dedicated" | "existing" | "ego" | "ego-existing" = input.browser ?? "dedicated";
  // The person's running Chrome / Ego asks at this computer on every connection. With
  // nobody there it would wait for nothing: use this computer's own browser instead.
  let away: number | null = null;
  if (requested === "existing" || requested === "ego-existing") {
    const idle = await (wait.idleSeconds ?? hostIdleSeconds)().catch(() => null);
    if (idle !== null && idle >= HOST_AWAY_AFTER_SECONDS) {
      away = idle;
      requested = requested === "existing" ? "dedicated" : "ego";
    }
  }
  const identities = requested === "dedicated" || requested === "ego";
  const kind = requested === "ego" ? "ego" : "chrome";
  const running = state.status !== "idle" && state.connection?.mode === requested
    ? state.connection.profile ?? null
    : null;
  let wanted = identities ? input.profile?.trim() || running : null;
  let created = false;
  if (identities && !wanted) {
    // The person picks the identity: one is used as is, several are theirs to choose from.
    const known = (await runtime.profiles())[kind];
    if (known.length > 1) {
      return {
        status: "choose_profile",
        browser: kind,
        profiles: known,
        message: `这台电脑的 ${kind === "ego" ? "Ego" : "Chrome"} 有 ${known.length} 个登录身份：${known.join("、")}。请问用户用哪个，再带上 "profile" 重新运行 open`,
      };
    }
    wanted = known[0] ?? "默认";
  } else if (identities && wanted && !running) {
    created = !(await runtime.profiles())[kind].includes(wanted);
  }
  if (
    state.status === "connected" &&
    (input.browser || input.profile) &&
    (state.connection?.mode !== requested || (wanted && state.connection?.profile !== wanted))
  ) {
    throw new Error(
      `浏览器已经以「${describe(state.connection?.mode, state.connection?.profile)}」连接；要换成「${describe(requested, wanted)}」，先运行 {"command":"close"} 再打开`,
    );
  }
  state = await openBrowserPage(
    json,
    { mode: requested, profile: identities ? wanted : null, url: input.url, from: state },
    wait,
    signal,
  );
  runtime.requestPanel(workspaceId);
  const mode = state.connection?.mode || requested;
  const page = state.tabs?.find((tab) => tab.targetId === state.targetId);
  return state.status === "connected"
    ? {
        status: "connected",
        connectionId: state.connectionId,
        browser: mode,
        targetId: state.targetId,
        ...(page ? { url: page.url, title: page.title } : {}),
        ...(state.connection?.profile ? { profile: state.connection.profile } : {}),
        message: `${away !== null ? `这台电脑已经 ${Math.floor(away / 60)} 分钟没人操作，用户自己的浏览器每次连接都要有人在本机点「允许」，所以改用了这台电脑自己的浏览器（登录会一直保留）。` : ""}${describe(mode, state.connection?.profile)}已连接，工作区的「远程浏览器」标签会显示它${created ? "。这是新身份：网站需要用户在这台电脑的 Chrome 标签里登录一次，之后会一直保留" : ""}`,
      }
    : {
        status: state.status,
        connectionId: state.connectionId,
        browser: mode,
        message: `${state.connection?.message || "浏览器正在连接"}。稍后运行 {"command":"status"}，status 为 connected 后再操作`,
      };
}

export function createRemoteBrowserTool(runtime: RemoteBrowserRuntime): AgentToolDefinition {
  return defineAgentTool({
    name: REMOTE_BROWSER_TOOL_NAME,
    title: "Remote browser",
    description:
      "Controls the real Chrome / Ego running on this computer (the workspace's 远程浏览器 panel). " +
      'Use {"command":"open","url":"<url>"} to open and show a page with this computer\'s own logins; ' +
      '{"command":"status"} reads the current connection; {"command":"tools"} lists browser tools; ' +
      '{"command":"call","connectionId":"<id>","name":"<tool>","arguments":{...}} invokes one; ' +
      '{"command":"profiles"} lists sign-in identities; {"command":"close"} closes the browser for this workspace.',
    input: remoteBrowserAgentInput,
    async execute(raw, { agent, signal }) {
      if (!agent.workspaceId) {
        const message = "当前会话不在这台电脑的工作区里，无法使用远程浏览器";
        return { isError: true, text: message, structuredContent: { error: message } };
      }
      try {
        const output = await executeRemoteBrowserCommand(runtime, agent.workspaceId, raw, signal);
        return { text: JSON.stringify(output), structuredContent: output };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { isError: true, text: message, structuredContent: { error: message } };
      }
    },
  });
}

/** The open request with the tool and instructions attached; everything else passes through unchanged. */
export function withRemoteBrowser(
  request: PluginSessionOpenRequest,
  tool: AgentToolDefinition,
): PluginSessionOpenRequest {
  if (request.purpose !== "interactive") return request;
  const tools = request.tools.some((entry) => entry.name === tool.name) ? request.tools : [...request.tools, tool];
  const instructions = remoteBrowserInstructions();
  const appendSystemPrompt = request.appendSystemPrompt?.includes(instructions)
    ? request.appendSystemPrompt
    : [...(request.appendSystemPrompt ?? []), instructions];
  return { ...request, tools, appendSystemPrompt };
}
