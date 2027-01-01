import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * RPC contracts between the plugin's settings screen, its widget renderer and
 * the daemon side. The switches say which sessions are told about the
 * `paseo-ui` fence, whether widgets may load libraries from the CDN list, and
 * whether a widget's follow-up is shown for confirmation before it is sent.
 */

export const settingsSwitchesSchema = z.object({
  /** Whether sessions are told about the `paseo-ui` fence. */
  injectPrompt: z.boolean(),
  /** Whether widgets may load script libraries and fonts from the CDN list. */
  allowCdn: z.boolean(),
  /** Whether a widget's follow-up is shown for confirmation before it is sent. */
  confirmFollowUp: z.boolean(),
});
export type SettingsSwitches = z.infer<typeof settingsSwitchesSchema>;

/** What is stored, and what the settings page shows. */
export const generativeUiSettingsSchema = settingsSwitchesSchema;
export type GenerativeUiSettings = z.infer<typeof generativeUiSettingsSchema>;

export const DEFAULT_SETTINGS: GenerativeUiSettings = {
  injectPrompt: true,
  allowCdn: true,
  confirmFollowUp: true,
};

const settingsResult = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  settings: generativeUiSettingsSchema,
});

/** The three switches as they are stored. */
export const listGenerativeUiSettingsRpc = defineRpc({
  name: "generative-ui.settings.list",
  input: z.object({}),
  output: settingsResult,
});

/** Stores the three switches. A session opened from then on follows them; no reload. */
export const saveGenerativeUiSettingsRpc = defineRpc({
  name: "generative-ui.settings.save",
  input: settingsSwitchesSchema,
  output: settingsResult,
});
