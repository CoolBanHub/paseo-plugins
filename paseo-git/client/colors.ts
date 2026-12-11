/**
 * Palette shared by graph lanes, ref badges and file-status colors. Lane
 * colors follow the IntelliJ IDEA commit graph; file statuses mirror the
 * JetBrains VCS colors. All are medium tones readable on light and dark hosts.
 */
export const LANE_COLORS = [
  "#3a8ee6", // ui-rules-allow: IDEA's own lane colour, the same in both themes
  "#c75450", // ui-rules-allow: IDEA's own lane colour, the same in both themes
  "#59a869", // ui-rules-allow: IDEA's own lane colour, the same in both themes
  "#e5c07b", // ui-rules-allow: IDEA's own lane colour, the same in both themes
  "#b07cd8", // ui-rules-allow: IDEA's own lane colour, the same in both themes
  "#2aa198", // ui-rules-allow: IDEA's own lane colour, the same in both themes
  "#d19a66", // ui-rules-allow: IDEA's own lane colour, the same in both themes
  "#56b6c2", // ui-rules-allow: IDEA's own lane colour, the same in both themes
] as const;

/** JetBrains-style file status colors (added/modified/deleted/renamed/conflict). */
export const STATUS_COLORS = {
  added: "#6a8759", // ui-rules-allow: IDEA's own file-status colour, the same in both themes
  modified: "#6897bb", // ui-rules-allow: IDEA's own file-status colour, the same in both themes
  deleted: "#6c6c6c", // ui-rules-allow: IDEA's own file-status colour, the same in both themes
  renamed: "#b9b462", // ui-rules-allow: IDEA's own file-status colour, the same in both themes
  conflict: "#d1675a", // ui-rules-allow: IDEA's own file-status colour, the same in both themes
} as const;

/** Ref badge colors, IDEA Git Log style: local green, remote purple, tag gold, HEAD red. */
export const REF_COLORS = {
  local: "#59a869", // ui-rules-allow: IDEA's own ref colour, the same in both themes
  remote: "#b07cd8", // ui-rules-allow: IDEA's own ref colour, the same in both themes
  tag: "#e5c07b", // ui-rules-allow: IDEA's own ref colour, the same in both themes
  head: "#c75450", // ui-rules-allow: IDEA's own ref colour, the same in both themes
} as const;

/**
 * One of the colors above where it is written as text or drawn as an icon on
 * a tint of its own. On a light theme the color is weighted toward the text
 * color until it holds 4.5:1 there; on a dark one, where IDEA's red holds
 * 3.1:1 on its own tint, it is weighted toward white.
 */
export function statusText(color: string, ink: string, light: boolean): string {
  return light ? mixWithBackground(color, ink, 0.34) : mixWithBackground(color, INK_WHITE, 0.28);
}

// Black and white rather than the host's text and background: a chip keeps one color in both
// themes, so the letter on it keeps one too.
const INK_BLACK = "#000000"; // ui-rules-allow: the letter of a chip of a fixed color is black or white in both themes
const INK_WHITE = "#ffffff"; // ui-rules-allow: the letter of a chip of a fixed color is black or white in both themes

/** Relative luminance, the way WCAG counts it. */
function luminance(color: string): number {
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = parseHex(color).map(channel);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * The letter to write on a solid chip of one of the colors above: black or
 * white, whichever reads better on it. IDEA's file-status colors sit in the
 * middle of the scale, where white holds 2–4:1 — on a renamed file's olive
 * 2.2:1 — so most of them take black. 0.179 is where the two change places.
 */
export function inkOn(color: string): string {
  return luminance(color) > 0.179 ? INK_BLACK : INK_WHITE;
}

/** Status letter → color kind (A/? → added, M/T → modified, R/C → renamed, U-family → conflict). */
export function statusColorOf(status: string): string {
  if (status.startsWith("A") || status.startsWith("?")) return STATUS_COLORS.added;
  if (status.startsWith("D")) return STATUS_COLORS.deleted;
  if (status.startsWith("R") || status.startsWith("C")) return STATUS_COLORS.renamed;
  if (status.startsWith("U") || status.length === 2) return STATUS_COLORS.conflict;
  return STATUS_COLORS.modified;
}

export function laneColor(lane: number): string {
  return LANE_COLORS[((lane % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length];
}

export function hashStringColor(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) | 0;
  }
  return LANE_COLORS[Math.abs(hash) % LANE_COLORS.length];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseHex(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

function toHexChannels(r: number, g: number, b: number): string {
  const part = (value: number) => clamp(Math.round(value), 0, 255).toString(16).padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`;
}

/** Mix `color` toward `background`; weight 0 keeps the color, 1 returns the background. */
export function mixWithBackground(color: string, background: string, weight: number): string {
  const [r1, g1, b1] = parseHex(color);
  const [r2, g2, b2] = parseHex(background);
  const w = clamp(weight, 0, 1);
  return toHexChannels(
    r1 + (r2 - r1) * w,
    g1 + (g2 - g1) * w,
    b1 + (b2 - b1) * w,
  );
}
