// The one palette every plugin screen reads, derived from the eleven colors
// Paseo hands a plugin, so the UI follows the host between light and dark.
// This file stays free of React so tests can import it directly.

/** The colors Paseo passes to plugin surfaces (PluginTheme["colors"]). */
export interface ThemeColors {
  surface0: string;
  surface1: string;
  surface2: string;
  border: string;
  foreground: string;
  foregroundMuted: string;
  accent: string;
  accentForeground: string;
  statusSuccess: string;
  statusWarning: string;
  statusDanger: string;
}

/** Used until a KitProvider supplies the host's colors. */
export const FALLBACK_COLORS: ThemeColors = {
  surface0: "#f7f7f8",
  surface1: "#ffffff",
  surface2: "#f0f0f2",
  border: "#e3e3e6",
  foreground: "#1b1b1f",
  foregroundMuted: "#6d6d78",
  accent: "#3b5bfd",
  accentForeground: "#ffffff",
  statusSuccess: "#1f9d55",
  statusWarning: "#b7791f",
  statusDanger: "#d24545",
};

type Rgb = [number, number, number];

/** The channels of a `#rgb`, `#rrggbb` or `rgb()/rgba()` color; null for anything else. */
export function parseColor(color: string): Rgb | null {
  const value = color.trim();
  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
  if (hex) {
    const full = hex.length === 3 ? hex.split("").map((part) => part + part).join("") : hex;
    return [0, 2, 4].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16)) as Rgb;
  }
  const rgb = value.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}

/** `color` at the given opacity, for tinted backgrounds and borders. */
export function alpha(color: string, opacity: number): string {
  const rgb = parseColor(color);
  return rgb ? `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${opacity})` : color;
}

/** A blend of two colors: 0 keeps `from`, 1 is `to`. */
export function mix(from: string, to: string, amount: number): string {
  const start = parseColor(from);
  const end = parseColor(to);
  if (!start || !end) return from;
  const channel = (index: number) => {
    const value = Math.round(start[index] + (end[index] - start[index]) * amount);
    return Math.max(0, Math.min(255, value)).toString(16).padStart(2, "0");
  };
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

/** Relative luminance, 0 for black and 1 for white. */
export function luminance(color: string): number {
  const rgb = parseColor(color);
  if (!rgb) return 0;
  const [r, g, b] = rgb.map((part) => {
    const value = part / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export interface Palette {
  /** True while the host is on a light theme. */
  light: boolean;
  /** Page background, cards and panels, inputs and controls raised on a card. */
  bg: string;
  surface: string;
  raised: string;
  /** Code and wells set into a card. */
  sunken: string;
  /** Hairlines, and the stronger one a focused or hovered control wears. */
  line: string;
  lineStrong: string;
  /** Text, secondary text, text one step quieter still. */
  text: string;
  muted: string;
  faint: string;
  /** Secondary text set on a tint: a selected row, a neutral tag, a control's track. */
  mutedOnTint: string;
  /** Filled buttons and switches, and the text on them. */
  brand: string;
  brandText: string;
  /** Accent-colored text and icons on a card. */
  accent: string;
  /** The wash under a selected row or pill. */
  selectedWash: string;
  hover: string;
  press: string;
  /** Status colors for dots, bars and fills. */
  success: string;
  warning: string;
  danger: string;
  /** The same colors where they appear as text: heavier on a light theme. */
  successText: string;
  warningText: string;
  dangerText: string;
  /** Category hues for icon tiles and charts. */
  purple: string;
  blue: string;
  teal: string;
  pink: string;
  gold: string;
}

export function makePalette(colors: ThemeColors): Palette {
  const light = luminance(colors.surface0) > 0.45;
  const ink = light ? "#000000" : "#ffffff";
  // Hues for categories: lighter on dark backgrounds, deeper on light ones.
  const hue = (dark: string, onLight: string) => (light ? onLight : dark);
  // Status colors arrive tuned for fills; as text over a light tint they need more weight.
  const asText = (color: string) => (light ? mix(color, ink, 0.32) : color);
  return {
    light,
    bg: colors.surface0,
    surface: colors.surface1,
    raised: colors.surface2,
    sunken: light ? mix(colors.surface0, ink, 0.035) : mix(colors.surface0, "#000000", 0.35),
    line: colors.border,
    lineStrong: mix(colors.border, colors.foreground, 0.18),
    text: colors.foreground,
    muted: colors.foregroundMuted,
    faint: mix(colors.foregroundMuted, colors.surface0, 0.38),
    // A tint under secondary text costs some of its contrast, so on a light theme it is weighted toward ink.
    mutedOnTint: light ? mix(colors.foregroundMuted, ink, 0.2) : colors.foregroundMuted,
    brand: colors.accent,
    brandText: colors.accentForeground,
    accent: light ? colors.accent : mix(colors.accent, "#ffffff", 0.25),
    selectedWash: alpha(colors.accent, light ? 0.1 : 0.12),
    hover: alpha(colors.foreground, light ? 0.05 : 0.06),
    press: alpha(colors.foreground, 0.1),
    success: colors.statusSuccess,
    warning: colors.statusWarning,
    danger: colors.statusDanger,
    successText: asText(colors.statusSuccess),
    warningText: asText(colors.statusWarning),
    dangerText: asText(colors.statusDanger),
    purple: hue("#a78bfa", "#7c3aed"),
    blue: hue("#60a5fa", "#2563eb"),
    teal: hue("#34d399", "#059669"),
    pink: hue("#f472b6", "#db2777"),
    gold: hue("#e5c07b", "#a88412"),
  };
}

/** The eleven colors as one string, to tell whether a fresh theme object changed anything. */
export function paletteKey(colors: ThemeColors): string {
  return [
    colors.surface0, colors.surface1, colors.surface2, colors.border,
    colors.foreground, colors.foregroundMuted, colors.accent, colors.accentForeground,
    colors.statusSuccess, colors.statusWarning, colors.statusDanger,
  ].join("|");
}
