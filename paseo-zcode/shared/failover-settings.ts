import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * RPC contracts between the failover settings screen and the daemon-side
 * handler. The settings name providers, never credentials.
 */

const settings = z.object({
  /** Whether a session moves to another coding-plan account when its allowance runs out. */
  enabled: z.boolean(),
  /** The API-key coding plans that stand in for one another, in the desktop app's order. */
  accounts: z.array(z.object({
    providerId: z.string(),
    providerName: z.string(),
  })),
});

const settingsResult = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  settings,
});

/** The failover switch and the accounts it applies to. */
export const listFailoverSettingsRpc = defineRpc({
  name: "zcode.failover.settings.list",
  input: z.object({}),
  output: settingsResult,
});

/** Switches automatic failover on or off; it takes effect without a reload. */
export const saveFailoverSettingsRpc = defineRpc({
  name: "zcode.failover.settings.save",
  input: z.object({
    enabled: z.boolean(),
  }),
  output: settingsResult,
});
