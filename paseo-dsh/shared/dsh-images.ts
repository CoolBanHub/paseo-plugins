import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Images that dsh tools return, on Paseo's timeline. dsh hands the model a
 * native image block beside a short text envelope, and Paseo's tool rows
 * carry text only, so every image also becomes a plugin row that shows it.
 * The row holds dsh's durable reference to the image, never its bytes: the
 * renderer asks the daemon for them through `loadDshImageRpc`.
 */

/** The id Paseo installs this plugin under; a plugin row names it as its owner. */
export const DSH_PLUGIN_ID = "dsh";
export const DSH_IMAGE_ITEM_KIND = "dsh-image";
export const DSH_IMAGE_ITEM_VERSION = 1;

/** dsh's reference to a stored image: the digest of the bytes it normalized. */
const attachmentId = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** Where an image is: dsh's store by digest, and the file the tool read while it still exists. */
export const dshImageRefSchema = z.object({
  attachmentId,
  path: z.string().min(1).optional(),
});
export type DshImageRef = z.output<typeof dshImageRefSchema>;

/** What one image row carries. */
export const dshImageItemDataSchema = z.object({
  callId: z.string(),
  tool: z.string(),
  image: dshImageRefSchema.extend({
    /** dsh's normalized size, so the row keeps its height before the image has loaded. */
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
  }),
});
export type DshImageItemData = z.output<typeof dshImageItemDataSchema>;

/** The bytes of one image a tool returned, as the data URL its row shows. */
export const loadDshImageRpc = defineRpc({
  name: "dsh.image.load",
  input: dshImageRefSchema,
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable(),
    /** `data:<mime>;base64,<bytes>`; empty when `ok` is false. */
    dataUrl: z.string(),
  }),
});
export type DshImageLoadResult = z.output<typeof loadDshImageRpc.output>;
