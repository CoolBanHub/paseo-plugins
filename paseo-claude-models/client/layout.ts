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
