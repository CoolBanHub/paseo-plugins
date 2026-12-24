import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * RPC contracts between the plugin's settings screen and the daemon side. A
 * setting says which providers' sessions get token usage rows.
 */

const switches = z.object({
  /** Whether Claude Code sessions get token usage rows. */
  claude: z.boolean(),
  /** Whether Codex sessions get token usage rows. */
  codex: z.boolean(),
});

export const tokenUsageSettingsSchema = switches.extend({
  /** Why no rows can be added on this host, in one sentence; null when they can. */
  unavailable: z.string().nullable(),
});
export type TokenUsageSettings = z.infer<typeof tokenUsageSettingsSchema>;

const settingsResult = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  settings: tokenUsageSettingsSchema,
});

/** The two switches, and whether the plugin can add rows here at all. */
export const listTokenUsageSettingsRpc = defineRpc({
  name: "token-usage.settings.list",
  input: z.object({}),
  output: settingsResult,
});

/** Switches rows on or off per provider. A session opened from then on follows it; no reload. */
export const saveTokenUsageSettingsRpc = defineRpc({
  name: "token-usage.settings.save",
  input: switches,
  output: settingsResult,
});

/**
 * Runs the start-up checks again — the plugin directory, the tap, the socket —
 * for once what they depend on has changed; no reload. Says what the page shows after.
 */
export const checkTokenUsageRpc = defineRpc({
  name: "token-usage.settings.check",
  input: z.object({}),
  output: settingsResult,
});
