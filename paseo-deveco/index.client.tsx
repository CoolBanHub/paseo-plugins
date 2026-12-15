import type { PluginClientContext } from "@getpaseo/plugin/client";

// DevEco Code is a native provider. This plugin adds no screens or controls of
// its own; its sessions appear alongside Claude Code, Codex, dsh and ZCode.
export default function contribute(_client: PluginClientContext) {
  return () => {};
}
