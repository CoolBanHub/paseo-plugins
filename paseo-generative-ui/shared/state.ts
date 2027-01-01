import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * RPC contracts for what a widget remembers between renders. A widget saves
 * its state through the host, which keeps it under the plugin's data
 * directory, so the state is there when the same widget is drawn again.
 *
 * A widget is known by a key the client derives from its agent and its
 * fragment; the daemon only checks the key's shape and the state's size.
 */

/** A widget key: sixteen lowercase hex digits. */
export const widgetKeySchema = z.string().regex(/^[a-f0-9]{16}$/);
export type WidgetKey = z.infer<typeof widgetKeySchema>;

/**
 * What a widget saves. Both halves are JSON values, which is all the wire
 * carries: `model` is shared with the agent along with a follow-up, `view`
 * is for the widget alone.
 */
export const widgetStateSchema = z.object({
  model: z.unknown().optional(),
  view: z.unknown().optional(),
});
export type WidgetState = z.infer<typeof widgetStateSchema>;

/** A stored state, with when it was saved. */
export const storedWidgetStateSchema = z.object({
  model: z.unknown().nullable(),
  view: z.unknown().nullable(),
  savedAt: z.number(),
});
export type StoredWidgetState = z.infer<typeof storedWidgetStateSchema>;

const outcome = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
});

/** The state a widget saved, or null when it never did. */
export const readWidgetStateRpc = defineRpc({
  name: "generative-ui.state.read",
  input: z.object({ key: widgetKeySchema }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable(),
    state: storedWidgetStateSchema.nullable(),
  }),
});

/** Saves a widget's state, replacing what it saved before. */
export const writeWidgetStateRpc = defineRpc({
  name: "generative-ui.state.write",
  input: z.object({ key: widgetKeySchema, state: widgetStateSchema }),
  output: outcome,
});
