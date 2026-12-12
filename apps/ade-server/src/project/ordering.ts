/** Pure rules of the project list: order and the 7-day auto-collapse (spec m1/01 §Ordem). */

/** A project with no activity for this long collapses by itself, once. */
export const AUTO_COLLAPSE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export interface CollapseState {
  readonly collapsed: boolean;
  /** ISO 8601 UTC. */
  readonly lastActivityAt: string;
  /** The `lastActivityAt` the auto-collapse already acted on, or `null` if it never did. */
  readonly autoCollapsedActivityAt: string | null;
}

/**
 * Applies the auto-collapse at `nowMs`. Returns `state` itself when nothing changes.
 *
 * The project collapses when it is expanded, has been idle for 7 days, and the auto-collapse has
 * not acted on this same `lastActivityAt` yet. Expanding it again keeps the marker, so it stays open
 * until new activity moves `lastActivityAt` past the marker.
 */
export function applyAutoCollapse<S extends CollapseState>(state: S, nowMs: number): S {
  if (state.collapsed) return state;
  const lastActivityMs = Date.parse(state.lastActivityAt);
  if (!Number.isFinite(lastActivityMs) || nowMs - lastActivityMs < AUTO_COLLAPSE_AFTER_MS) return state;
  if (state.autoCollapsedActivityAt !== null && state.autoCollapsedActivityAt >= state.lastActivityAt) return state;
  return { ...state, collapsed: true, autoCollapsedActivityAt: state.lastActivityAt };
}

export interface SortableProject {
  readonly pinned: boolean;
  /** ISO 8601 UTC, when it was pinned. */
  readonly pinnedAt: string | null;
  readonly lastActivityAt: string;
  readonly createdAt: string;
  readonly name: string;
}

/** Pinned first, in the order they were pinned; then the others, most recent activity first. */
export function compareProjects(a: SortableProject, b: SortableProject): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.pinned) {
    const byPin = (a.pinnedAt ?? "").localeCompare(b.pinnedAt ?? "");
    if (byPin !== 0) return byPin;
  } else {
    const byActivity = b.lastActivityAt.localeCompare(a.lastActivityAt);
    if (byActivity !== 0) return byActivity;
  }
  const byCreation = a.createdAt.localeCompare(b.createdAt);
  return byCreation !== 0 ? byCreation : a.name.localeCompare(b.name);
}

export function sortProjects<P extends SortableProject>(projects: ReadonlyArray<P>): Array<P> {
  return [...projects].sort(compareProjects);
}
