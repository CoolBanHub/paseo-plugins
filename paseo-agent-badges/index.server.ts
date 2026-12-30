import type { PluginServerContext } from "@getpaseo/plugin/server";

// This plugin reads only what the app already holds about each agent and draws
// it on the sidebar's workspace rows, so its server side has nothing to do.
export default function contribute(_server: PluginServerContext) {
  return () => {};
}
