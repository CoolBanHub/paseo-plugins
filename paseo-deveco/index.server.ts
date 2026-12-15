import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createDevecoProvider } from "./server/provider.ts";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createDevecoProvider());
  return () => {};
}
