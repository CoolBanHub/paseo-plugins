/**
 * Layout thresholds of the models screen.
 */

/** Below this window width the source rail becomes a row of chips above the list. */
export const WIDE_MIN_WIDTH = 960;

/** Width of the source rail while it sits beside the list. */
export const RAIL_WIDTH = 224;

/** Below this pane width a model row puts its id and actions on a second line. */
const ROW_WRAPS_BELOW = 560;

/** Whether a model row in a pane this many pixels wide has to fold onto two lines. */
export function rowWraps(paneWidth: number): boolean {
  return paneWidth < ROW_WRAPS_BELOW;
}

/**
 * Where a view that got this layout event starts from the left, or null when
 * the event carries no layout. React Native recycles its events: once the
 * handler returns, `nativeEvent` is null, and a state updater runs only after
 * the handler. So the position is read here, at the event, and never from the
 * event object later.
 */
export function layoutX(event: { nativeEvent?: { layout?: { x?: number } } | null } | null | undefined): number | null {
  const x = event?.nativeEvent?.layout?.x;
  return typeof x === "number" ? x : null;
}
