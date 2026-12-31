import type { PluginClientContext } from "@getpaseo/plugin/client";

// Nothing to draw: the plugin only attaches an agent tool from the server.
export default function contribute(_client: PluginClientContext) {
  return () => {};
}
