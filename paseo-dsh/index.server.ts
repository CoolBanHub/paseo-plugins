import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createDshProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  const log = (message: string, detail?: unknown) =>
    console.log(`[dsh] ${message}`, detail === undefined ? "" : JSON.stringify(detail).slice(0, 600));
  server.registerProvider(createDshProvider(log));
  return () => {};
}
