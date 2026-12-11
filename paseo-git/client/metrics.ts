// The sizes of the Git panel — type, rows, icons, boxes — after the kit's type
// scale and the density the person picked. Everything that draws takes its
// numbers from the one Metrics GitPanel hands down, so no view has a size of
// its own and one switch makes the whole panel denser.
//
// Free of React and of the host's modules, so the tests load it straight into
// Node; for the same reason the type scale is imported from the kit's token
// file by its explicit path rather than from the kit's index.
import { type } from "./kit/tokens.ts";
import type { Density } from "../shared/view.ts";

export interface Metrics {
  /** A phone-width panel: finger-sized controls and rows of two lines. */
  phone: boolean;
  density: Density;
  /** Primary text of a row: subjects, names, messages. */
  text: number;
  /** Secondary text: times, authors, folders, counts. */
  meta: number;
  /** Column and group headers (with the 600 weight of the kit's label). */
  label: number;
  /** Monospace text: hashes, paths, refs. */
  mono: number;
  /** Height of a list row, and of one row of the commit graph. */
  row: number;
  /** An icon inside a row. */
  icon: number;
  /** Room above and below a row's content. */
  padY: number;
  /** Side of a checkbox, and of the badge that carries a file's status letter. */
  box: number;
  /** Height of the row of column headers. */
  head: number;
}

/**
 * The two densities, for a panel that is not a phone. Standard is the kit's
 * own scale; compact keeps every line single-size but smaller, and never
 * goes below the kit's floor of 11.
 */
const DENSITY_SIZES: Record<Density, Pick<Metrics, "text" | "meta" | "label" | "mono" | "row" | "icon" | "padY" | "box" | "head">> = {
  standard: {
    text: type.body.fontSize,
    meta: type.small.fontSize,
    label: type.label.fontSize,
    mono: type.small.fontSize,
    row: 36,
    icon: 14,
    padY: 6,
    box: 16,
    head: 28,
  },
  compact: {
    text: type.small.fontSize,
    meta: type.label.fontSize,
    label: type.label.fontSize,
    mono: type.label.fontSize,
    row: 28,
    icon: 12,
    padY: 3,
    box: 14,
    head: 24,
  },
};

export function metricsFor({ phone, density }: { phone: boolean; density: Density }): Metrics {
  const sizes = DENSITY_SIZES[density];
  if (!phone) return { phone, density, ...sizes };
  // Two lines of text per row and targets a finger can hit, at the standard scale:
  // a phone is where a smaller type would cost more than the room it saves.
  const standard = DENSITY_SIZES.standard;
  return {
    phone,
    density,
    text: standard.text,
    meta: standard.meta,
    label: standard.label,
    mono: standard.mono,
    row: 54,
    icon: 15,
    padY: 7,
    box: 18,
    head: 28,
  };
}

/** Width of one character of the monospace font at `fontSize`: SF Mono, Menlo and Consolas are 0.6 em wide. */
export const monoAdvance = (fontSize: number): number => Math.round(fontSize * 0.6 * 100) / 100;

/**
 * The width a column needs to show `sample` whole, in the monospace font,
 * with room for its padding and resize handle.
 */
export function fitColumn(sample: string, fontSize: number, room = 20): number {
  return Math.ceil([...sample].length * monoAdvance(fontSize)) + room;
}

/** The longest of the strings in a list, by characters; the empty string for an empty list. */
export function longest(samples: readonly string[]): string {
  let widest = "";
  for (const sample of samples) {
    if ([...sample].length > [...widest].length) widest = sample;
  }
  return widest;
}

/** Narrowest and widest the hash column can be set to. */
export const HASH_COL_MIN = 56;
export const HASH_COL_MAX = 220;

/**
 * The width the hash column starts at: enough for the longest abbreviation
 * among the loaded commits, so that a hash never wraps or is cut. A
 * repository of any size abbreviates to eight characters and more; a fixed
 * width that suits a small one breaks on the first big one.
 */
export function hashColumnWidth(shortHashes: readonly string[], metrics: Metrics): number {
  const widest = longest(shortHashes);
  const needed = widest.length > 0 ? fitColumn(widest, metrics.mono) : HASH_COL_MIN;
  return Math.max(HASH_COL_MIN, Math.min(HASH_COL_MAX, needed));
}

/** Room between two reference chips of a commit row. */
export const CHIP_GAP = 4;
/** The width the "+N" chip is taken to be before it has laid out: its padding and two characters of the mono type. */
export const FOLD_CHIP_WIDTH = 10 + Math.ceil(2 * monoAdvance(type.label.fontSize));

/**
 * The share of the line the reference chips of a row may take at most; the
 * commit's subject beside them has the rest. The subject is what a row is
 * read for, and keeps most of the room however long its branches are named.
 */
export const CHIP_SHARE = 0.45;
export const chipBudget = (area: number): number => Math.round(area * CHIP_SHARE);

/**
 * How many of the chips, in the order they are drawn, fit whole into `room`;
 * the rest fold into one more chip of `foldWidth`. A chip is never cut to
 * fit — "fea" tells nothing — and the first stays however narrow the room:
 * a count alone would say even less about where the commit is.
 */
/** The least the chips keep of a line that holds more than the subject: a short name and a "+N". */
export const CHIP_FLOOR = 64;
/** Room between the chips and what follows them on their line. */
export const CHIP_GAP_AFTER = 6;

/**
 * The width the chips of a row may take. Beside the subject alone (a panel
 * that is not a phone) it is their share of the line. Where the hash, the
 * author and the time follow them at their full width (the second line of
 * a phone's row) it is what `after` leaves, and never less than the floor.
 */
export function chipRoom(line: number, after = 0): number {
  if (after <= 0) return chipBudget(line);
  return Math.max(CHIP_FLOOR, line - after - CHIP_GAP_AFTER);
}

/** The widest a chip is drawn: a longer name ends in an ellipsis already. */
export const CHIP_MAX = 136;

/**
 * What becomes of the chips once they are folded, in a room narrower than
 * they are (the second line of a phone's row, where the time is still to
 * come): they fit; or one chip that is cut short by its own cap gives way
 * further; or a chip that would be cut for the first time — then the chips
 * are `crowded`, and what was to follow them gives way instead.
 */
export function chipFit(shown: readonly number[], room: number, fold: number): "fits" | "shorten" | "crowded" {
  const need = shown.reduce((sum, width) => sum + width, 0) + CHIP_GAP * Math.max(0, shown.length - 1) + fold;
  if (need <= room) return "fits";
  // The folding leaves one chip before it leaves a chip shorter than its name.
  return shown.length === 1 && shown[0] >= CHIP_MAX - 0.5 ? "shorten" : "crowded";
}

export function chipsThatFit(widths: readonly number[], room: number, foldWidth = FOLD_CHIP_WIDTH): number {
  let used = 0;
  for (const [index, width] of widths.entries()) {
    const more = index < widths.length - 1;
    const need = used + width + (more ? CHIP_GAP + foldWidth : 0);
    if (need > room) return Math.max(1, index);
    used += width + CHIP_GAP;
  }
  return widths.length;
}
