import { homedir } from "node:os";
import { join } from "node:path";
import { GENERATIVE_UI_PLUGIN_ID } from "../shared/protocol.ts";

/**
 * Where the plugin keeps what it remembers: its settings and the states
 * widgets save. One directory under PASEO_HOME, the way the token-usage
 * plugin keeps its own.
 */
export function generativeUiDataDirectory(explicit?: string): string {
  if (explicit) return explicit;
  const paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(paseoHome, "plugin-data", GENERATIVE_UI_PLUGIN_ID);
}
