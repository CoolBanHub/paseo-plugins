import type { AcpTransformer } from "@getpaseo/plugin/server/acp";

/**
 * How wide Paseo thinks a composer control is: seven pixels per code point
 * (`fontScale * 7 * label.length`), which is about right for Latin text but
 * half the rendered width of a CJK glyph. A Chinese option label therefore
 * passes Paseo's full-toolbar width check and is then clipped to an ellipsis
 * in the composer. Pad each CJK code point with a zero-width space so the
 * estimate covers the glyph: when the settings would not fit, Paseo folds
 * them into its Features sheet instead of truncating them, and when they do
 * fit the label is unchanged on screen.
 */
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/u;
const WIDTH_PAD = "\u200b";

export function composerPillLabel(label: string): string {
  let padded = "";
  for (const char of label) padded += CJK.test(char) ? char + WIDTH_PAD : char;
  return padded;
}

/**
 * Pads the choices of this plugin's composer settings on their way to Paseo.
 * Values stay untouched, so ACP writes and option lookups are unaffected.
 */
export const dshComposerLabelsTransformer: AcpTransformer = {
  config(state) {
    if (!state.settings?.length) return state;
    return {
      ...state,
      settings: state.settings.map((setting) => setting.type === "select"
        ? {
            ...setting,
            options: setting.options.map((option) => ({
              ...option,
              label: composerPillLabel(option.label),
            })),
          }
        : setting),
    };
  },
};
