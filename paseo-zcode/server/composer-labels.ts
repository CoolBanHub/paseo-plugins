/**
 * Paseo estimates a composer control's width at seven pixels per code point.
 * That is about right for Latin text but half the rendered width of a CJK
 * glyph, so a Chinese option label passes Paseo's full-toolbar check and is
 * then clipped to an ellipsis. Pad each CJK code point with a zero-width
 * space so the estimate covers the glyph: when the setting would not fit,
 * Paseo folds it into its Features sheet instead of truncating it, and when
 * it does fit the label is unchanged on screen.
 */
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/u;
const WIDTH_PAD = "\u200b";

export function composerPillLabel(label: string): string {
  let padded = "";
  for (const char of label) padded += CJK.test(char) ? char + WIDTH_PAD : char;
  return padded;
}
