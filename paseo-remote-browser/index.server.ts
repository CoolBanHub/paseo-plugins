import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  remoteBrowserCloseRpc,
  remoteBrowserHttpRpc,
  remoteBrowserOpenRpc,
  remoteBrowserPanelSubscription,
} from "./shared/contracts.ts";
import { createRemoteBrowserTool, withRemoteBrowser } from "./server/agent.ts";
import { browserRuntimeDirectory, pluginDataDirectory, resolvePluginSourceRoot } from "./server/paths.ts";
import { RemoteBrowserRuntime } from "./server/runtime.ts";

export default function contribute(server: PluginServerContext) {
  const waiters = new Set<(event: { type: "panel"; id: string; workspaceId: string }) => void | Promise<void>>();
  const runtime = new RemoteBrowserRuntime({
    runtimeDirectory: () => {
      const root = resolvePluginSourceRoot();
      if (!root) throw new Error("找不到远程浏览器运行时，请重新安装插件");
      return browserRuntimeDirectory(root);
    },
    data: pluginDataDirectory(),
    changed: (workspaceId, id) => {
      for (const push of waiters) void Promise.resolve(push({ type: "panel", id, workspaceId })).catch(() => undefined);
    },
  });

  server.handle(remoteBrowserOpenRpc, (input) => ({
    leaseId: runtime.open(input.viewerId, input.workspaceId),
  }));
  server.handle(remoteBrowserCloseRpc, async (input) => {
    await runtime.release(input.leaseId, input.viewerId);
    return { closed: true };
  });
  server.handle(remoteBrowserHttpRpc, (input) =>
    runtime.request(input.leaseId, input.path, input.method, input.body, input.connectionId));

  server.handle(remoteBrowserPanelSubscription, (_input, context) => {
    const push = context.push;
    waiters.add(push);
    const pending = runtime.pendingPanelRequest();
    if (pending) void push({ type: "panel", ...pending }).catch(() => undefined);
    context.signal.addEventListener("abort", () => { waiters.delete(push); }, { once: true });
  });

  const tool = createRemoteBrowserTool(runtime);
  const removeHook = server.addHook("agent.open.before", async ({ request }) => withRemoteBrowser(request, tool));
  return async () => {
    removeHook();
    await runtime.dispose();
  };
}
