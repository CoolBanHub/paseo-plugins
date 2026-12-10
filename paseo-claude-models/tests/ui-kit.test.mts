import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FALLBACK_COLORS,
  alpha,
  luminance,
  makePalette,
  mix,
  paletteKey,
  parseColor,
  type ThemeColors,
} from "../client/kit/palette.ts";

/** A dark theme in the shape the host passes: the same eleven keys, dark surfaces. */
const DARK: ThemeColors = {
  surface0: "#141416",
  surface1: "#1c1c1f",
  surface2: "#28282c",
  border: "#2e2e33",
  foreground: "#ececf1",
  foregroundMuted: "#9a9aa5",
  accent: "#7c8cff",
  accentForeground: "#141416",
  statusSuccess: "#34d399",
  statusWarning: "#f5b950",
  statusDanger: "#f87171",
};

test("colors parse from hex and rgb(), and pass through anything else", () => {
  assert.deepEqual(parseColor("#fff"), [255, 255, 255]);
  assert.deepEqual(parseColor("#3b5bfd"), [59, 91, 253]);
  assert.deepEqual(parseColor("rgb(1, 2, 3)"), [1, 2, 3]);
  assert.deepEqual(parseColor("rgba(10, 20, 30, 0.5)"), [10, 20, 30]);
  // Named and functional colors are left alone so a caller never gets a broken value.
  assert.equal(parseColor("transparent"), null);
  assert.equal(parseColor("var(--x)"), null);
});

test("alpha and mix blend channel by channel", () => {
  assert.equal(alpha("#000000", 0.1), "rgba(0,0,0,0.1)");
  assert.equal(alpha("not-a-color", 0.5), "not-a-color");
  assert.equal(mix("#000000", "#ffffff", 0), "#000000");
  assert.equal(mix("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(mix("#000000", "#ffffff", 1), "#ffffff");
  assert.equal(mix("oops", "#ffffff", 0.5), "oops");
});

test("the palette follows the host between light and dark", () => {
  const light = makePalette(FALLBACK_COLORS);
  const dark = makePalette(DARK);
  assert.equal(light.light, true);
  assert.equal(dark.light, false);

  // Surfaces, lines and text are the host's own colors on both themes.
  assert.equal(light.bg, FALLBACK_COLORS.surface0);
  assert.equal(light.surface, FALLBACK_COLORS.surface1);
  assert.equal(light.raised, FALLBACK_COLORS.surface2);
  assert.equal(light.line, FALLBACK_COLORS.border);
  assert.equal(dark.text, DARK.foreground);
  assert.equal(dark.muted, DARK.foregroundMuted);
  // A hairline and a wash are derived, never a raw theme color.
  assert.notEqual(light.lineStrong, light.line);
  assert.notEqual(dark.lineStrong, dark.line);
  assert.match(light.selectedWash, /^rgba\(/);
  assert.match(dark.hover, /^rgba\(/);
  assert.notEqual(light.selectedWash, dark.selectedWash);

  // The accent is already readable on light; on dark it is lightened a little for text and icons.
  assert.equal(light.accent, FALLBACK_COLORS.accent);
  assert.notEqual(dark.accent, DARK.accent);
  assert.equal(light.brand, FALLBACK_COLORS.accent);
  assert.equal(dark.brandText, DARK.accentForeground);
});

test("status colors are heavier where they are drawn as text on a light theme", () => {
  const light = makePalette(FALLBACK_COLORS);
  const dark = makePalette(DARK);
  // Bars and dots keep the host's color; text on light is mixed toward black so it stays readable.
  assert.equal(light.success, FALLBACK_COLORS.statusSuccess);
  assert.equal(light.danger, FALLBACK_COLORS.statusDanger);
  assert.ok(luminance(light.successText) < luminance(light.success));
  assert.ok(luminance(light.warningText) < luminance(light.warning));
  assert.ok(luminance(light.dangerText) < luminance(light.danger));
  // On dark the host's colors are used as they are.
  assert.equal(dark.successText, DARK.statusSuccess);
  assert.equal(dark.warningText, DARK.statusWarning);
  assert.equal(dark.dangerText, DARK.statusDanger);
});

test("secondary text on a tint stays readable on a light theme", () => {
  const light = makePalette(FALLBACK_COLORS);
  const dark = makePalette(DARK);
  // What the three tints come to: a tag's fill and the selected wash over the page, a control's track.
  const over = (tint: string, base: string) => {
    const [r, g, b, amount] = (tint.match(/[\d.]+/g) as string[]).map(Number);
    const [baseR, baseG, baseB] = parseColor(base) as [number, number, number];
    return `rgb(${Math.round(r * amount + baseR * (1 - amount))}, ${Math.round(g * amount + baseG * (1 - amount))}, ${Math.round(b * amount + baseB * (1 - amount))})`;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };
  // The host's muted color is kept as it is on plain surfaces, and made heavier only where a tint sits under it.
  assert.equal(light.muted, FALLBACK_COLORS.foregroundMuted);
  assert.ok(luminance(light.mutedOnTint) < luminance(light.muted));
  for (const tint of [over(light.selectedWash, light.bg), over(alpha(light.text, 0.06), light.bg), light.raised]) {
    assert.ok(contrast(light.mutedOnTint, tint) >= 4.5, `${light.mutedOnTint} on ${tint}`);
  }
  // On dark the host's muted color clears the same three tints by itself.
  assert.equal(dark.mutedOnTint, DARK.foregroundMuted);
  for (const tint of [over(dark.selectedWash, dark.bg), over(alpha(dark.text, 0.06), dark.bg), dark.raised]) {
    assert.ok(contrast(dark.muted, tint) >= 4.5, `${dark.muted} on ${tint}`);
  }
});

test("the palette key changes only when one of the eleven colors changes", () => {
  assert.equal(paletteKey(FALLBACK_COLORS), paletteKey({ ...FALLBACK_COLORS }));
  assert.notEqual(paletteKey(FALLBACK_COLORS), paletteKey({ ...FALLBACK_COLORS, border: "#000000" }));
  assert.notEqual(paletteKey(FALLBACK_COLORS), paletteKey(DARK));
});
