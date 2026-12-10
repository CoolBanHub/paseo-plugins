/**
 * Layout thresholds of the models screen, shared by the list pane and the
 * panes that replace or sit beside it.
 */

/** Below this window width the panes stack and navigate instead of splitting. */
export const WIDE_MIN_WIDTH = 960;

/** Width of the provider list while the panes sit side by side. */
export const LIST_WIDTH = 280;

/** A pane narrower than this cannot hold its header's title and actions on one row. */
const HEADER_STACKS_BELOW = 560;

/** Whether a pane this many pixels wide moves its header's actions to a second row. */
export function stacksHeader(paneWidth: number): boolean {
  return paneWidth < HEADER_STACKS_BELOW;
}
