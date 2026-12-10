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

test("the palette key changes only when one of the eleven colors changes", () => {
  assert.equal(paletteKey(FALLBACK_COLORS), paletteKey({ ...FALLBACK_COLORS }));
  assert.notEqual(paletteKey(FALLBACK_COLORS), paletteKey({ ...FALLBACK_COLORS, border: "#000000" }));
  assert.notEqual(paletteKey(FALLBACK_COLORS), paletteKey(DARK));
});
