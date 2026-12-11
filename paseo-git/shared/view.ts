import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * How dense the Git panel draws its lists. A view preference of the device,
 * not a property of the repository: it is kept per device, like the host's
 * own appearance settings.
 *
 * Device-scoped settings belong to the client: the panel and the settings
 * screen read and write this one through `useSettings`, and the server must
 * not register it. Shared between the two — must not import from server/ or
 * client/.
 */

export const DENSITIES = ["standard", "compact"] as const;

export type Density = (typeof DENSITIES)[number];

/** What each density is called in the settings and in the panel's view menu. */
export const DENSITY_LABELS: Record<Density, string> = {
  standard: "标准",
  compact: "紧凑",
};

export const gitViewValuesSchema = z.object({
  density: z.enum(DENSITIES).default("standard"),
});

export type GitViewValues = z.output<typeof gitViewValuesSchema>;

export const gitViewSettings = defineSettings({
  id: "git_manager_view",
  scope: "device",
  version: 1,
  schema: gitViewValuesSchema,
});

