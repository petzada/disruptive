/**
 * The scroll rule of the timeline (spec m1/03 §Rolagem): it sticks to the end while the agent
 * streams, unless you scroll up; then it stops following and offers "Ir para o fim" with how many
 * messages arrived since. Coming back near the end (by hand or with the button) follows again.
 *
 * Only a move up stops following: content that grows below does not change `scrollTop`, so a new
 * line never looks like the user leaving the end.
 */

export interface ScrollMetrics {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

/** How close to the end still counts as "at the end", in px. */
export const FOLLOW_THRESHOLD = 48;

export function distanceToEnd(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop);
}

export function isNearEnd(metrics: ScrollMetrics, threshold: number = FOLLOW_THRESHOLD): boolean {
  return distanceToEnd(metrics) <= threshold;
}

export interface FollowState {
  readonly following: boolean;
  /** `scrollTop` of the last scroll seen. */
  readonly lastTop: number;
  /** Number of timeline items when following stopped (for "N novas"). */
  readonly itemsAtLeave: number;
}

export function initialFollow(): FollowState {
  return { following: true, lastTop: 0, itemsAtLeave: 0 };
}

/** A scroll event happened: follow again near the end, stop following on a move up away from it. */
export function onScroll(state: FollowState, metrics: ScrollMetrics, items: number): FollowState {
  if (isNearEnd(metrics)) return { following: true, lastTop: metrics.scrollTop, itemsAtLeave: items };
  if (state.following && metrics.scrollTop < state.lastTop - 1) {
    return { following: false, lastTop: metrics.scrollTop, itemsAtLeave: items };
  }
  return { ...state, lastTop: metrics.scrollTop };
}

/** "Ir para o fim" or a message sent by the user: back to following. */
export function jumpToEnd(state: FollowState, items: number): FollowState {
  return { ...state, following: true, itemsAtLeave: items };
}

/** Items that arrived since following stopped (0 while following). */
export function unseenCount(state: FollowState, items: number): number {
  return state.following ? 0 : Math.max(0, items - state.itemsAtLeave);
}
