import type { AcpTransformer } from "@getpaseo/plugin/server/acp";

/**
 * How Paseo lays out an agent composer's control row (read from the 0.21.4
 * bundle): it walks five layouts from the widest and takes the first whose
 * estimated width fits the row. The widest layout draws every select setting
 * as a labelled pill and budgets it `7px * code points` for the selected
 * option's label; only when that layout does not fit does Paseo fold the
 * settings into its Features sheet. Nothing a plugin can send asks for the
 * sheet outright.
 *
 * So the widest layout is made never to fit: each option label leaves this
 * plugin longer than any control row is wide, and Paseo always shows the
 * settings under its Features button, whatever the window width. The padding
 * is zero-width spaces, which take no room wherever Paseo lays real text out
 * (the sheet and its menus), so the label reads the same. Values stay
 * untouched, so ACP writes and option lookups are unaffected.
 *
 * Should a later Paseo measure text instead of estimating it, the padding
 * stops counting and the settings return to the row when it has room.
 */

/** What Paseo budgets per code point of a label in its widest layout. */
const PX_PER_CODE_POINT = 7;

/**
 * Paseo caps a composer at 820 CSS px however wide the window is (measured
 * on 0.21.4 from 1280 to 2560 px viewports), so its control row stays under
 * 800px. 4096 clears that with room to spare, and even a single dsh setting
 * padded to this width alone is wider than the row.
 */
const FOLD_BELOW_WIDTH = 4096;

const FOLD_LABEL_LENGTH = Math.ceil(FOLD_BELOW_WIDTH / PX_PER_CODE_POINT);

const WIDTH_PAD = "\u200b";

/**
 * `label` followed by zero-width spaces until it is `FOLD_LABEL_LENGTH` code
 * points long. Every option of a setting comes out the same length, so
 * Paseo's estimate does not depend on which one is selected.
 */
export function composerPillLabel(label: string): string {
  const visible = Array.from(label).length;
  return visible >= FOLD_LABEL_LENGTH ? label : label + WIDTH_PAD.repeat(FOLD_LABEL_LENGTH - visible);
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
