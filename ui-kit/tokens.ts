// Type sizes, control heights, corner radii, spacing and motion for every
// plugin screen, after ui-kit/README.md. Pages take their values from here
// instead of writing their own, so two plugins never drift apart.

/** Type scale. Nothing a person reads goes below 11. */
export const type = {
  /** A pane or page title. */
  title: { fontSize: 16, fontWeight: "700" as const, lineHeight: 22 },
  /** A card or section title. */
  heading: { fontSize: 14, fontWeight: "600" as const, lineHeight: 20 },
  /** Running text and list titles (list titles add 500). */
  body: { fontSize: 13, lineHeight: 20 },
  /** Meta text, hints and button labels. */
  small: { fontSize: 12, lineHeight: 18 },
  /** Table and group headers, tags, field names. */
  label: { fontSize: 11, fontWeight: "600" as const, lineHeight: 16, letterSpacing: 0.2 },
  /** A number that stands on its own. */
  figure: { fontSize: 20, fontWeight: "600" as const, lineHeight: 24 },
} as const;

/** Counts, dates and hashes line up in columns. */
export const nums = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };

/** Control heights: sm for rows, toolbars and pills; md for page and dialog actions. */
export const height = { sm: 28, md: 32 } as const;

/** Corner radii: controls and inputs, cards and notices, tags, pills. */
export const radius = { control: 6, card: 8, tag: 4, pill: 999 } as const;

/** Spacing on a 4px grid. */
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const;

/**
 * Color and opacity changes ease over 120ms; nothing moves. react-native-web
 * reads these, React Native's types do not declare them, hence the cast.
 */
export const transition = {
  transitionDuration: "120ms",
  transitionProperty: "background-color, border-color, color, opacity",
} as object;
