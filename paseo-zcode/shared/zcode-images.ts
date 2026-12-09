import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Images that ZCode tools return, on Paseo's timeline. ZCode shows the model
 * an image beside a short text notice, and Paseo's tool rows carry text only,
 * so every image also becomes a plugin row that shows it. The row holds
 * ZCode's own reference to the image, never its bytes: the renderer asks the
 * daemon for them through `loadZcodeImageRpc`.
 */

/** The id Paseo installs this plugin under; a plugin row names it as its owner. */
export const ZCODE_PLUGIN_ID = "zcode";
export const ZCODE_IMAGE_ITEM_KIND = "zcode-image";
export const ZCODE_IMAGE_ITEM_VERSION = 1;

/**
 * ZCode's reference to a stored image: `zcode-artifact://<session>/<artifact>`,
 * as ZCode records it on the tool call it came from.
 */
const artifactUri = z.string().regex(/^zcode-artifact:\/\/[A-Za-z0-9._~!*'()%\-]+\/[A-Za-z0-9._~!*'()%\-]+$/);

/** Where an image is: ZCode's artifact store by URI, and the file the tool read while it still exists. */
export const zcodeImageRefSchema = z.object({
  uri: artifactUri,
  path: z.string().min(1).optional(),
});
export type ZcodeImageRef = z.output<typeof zcodeImageRefSchema>;

/** What one image row carries. */
export const zcodeImageItemDataSchema = z.object({
  callId: z.string(),
  tool: z.string(),
  image: zcodeImageRefSchema.extend({
    /** The image's pixel size, so the row keeps its height before the image has loaded. */
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
  }),
});
export type ZcodeImageItemData = z.output<typeof zcodeImageItemDataSchema>;

/** The bytes of one image a tool returned, as the data URL its row shows. */
export const loadZcodeImageRpc = defineRpc({
  name: "zcode.image.load",
  input: zcodeImageRefSchema,
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable(),
    /** `data:<mime>;base64,<bytes>`; empty when `ok` is false. */
    dataUrl: z.string(),
  }),
});
export type ZcodeImageLoadResult = z.output<typeof loadZcodeImageRpc.output>;
