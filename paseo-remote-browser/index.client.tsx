import type { PluginClientContext } from "@getpaseo/plugin/client";
import { RemoteBrowserPanel } from "./client/panel";
import { remoteBrowserPanelSubscription } from "./shared/contracts";

const PANEL_ID = "remote-browser";

export default function contribute(client: PluginClientContext) {
  const removePanel = client.addWorkspacePanel({
    id: PANEL_ID,
    title: "远程浏览器",
    icon: "Globe",
    locations: ["workspace", "explorer"],
    Component: RemoteBrowserPanel,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "remote-browser-open",
    title: "远程浏览器：打开面板",
    icon: "Globe",
    keywords: ["browser", "chrome", "remote", "浏览器", "远程浏览器"],
    context: "workspace",
    onSelect(context) {
      context.openPanel(PANEL_ID);
    },
  });

  // When an AI session opens the browser, bring up the workspace panel that shows it.
  let releasePanelSubscription: (() => void) | undefined;
  try {
    if (typeof client.subscribe === "function") {
      const handle = client.subscribe(
        remoteBrowserPanelSubscription,
        {},
        (event) => {
          try {
            client.openPanel(PANEL_ID, { workspaceId: event.workspaceId });
          } catch {
            // Older clients without openPanel keep the panel reachable from the workspace tab strip.
          }
        },
      );
      handle.ready?.catch(() => undefined);
      releasePanelSubscription = () => {
        void handle.release?.();
      };
    }
  } catch {
    // The panel still opens from its workspace tab when panel events are unavailable.
  }

  return () => {
    releasePanelSubscription?.();
    removeCommand();
    removePanel();
  };
}
