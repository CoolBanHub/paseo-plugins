import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerWhoami } from "./server/whoami";

export default function contribute(server: PluginServerContext) {
  return registerWhoami(server);
}
