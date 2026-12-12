import { describe, expect, test } from "bun:test";

import { AUTO_COLLAPSE_AFTER_MS, applyAutoCollapse, type CollapseState, sortProjects } from "./ordering.ts";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** A fake clock: `now` only moves when the test says so. */
const fakeClock = (start: number) => {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
};

describe("applyAutoCollapse (7 days, with a fake clock)", () => {
  test("does nothing before 7 days of inactivity", () => {
    const clock = fakeClock(T0);
    const state: CollapseState = { collapsed: false, lastActivityAt: iso(T0), autoCollapsedActivityAt: null };
    clock.advance(AUTO_COLLAPSE_AFTER_MS - 1);
    expect(applyAutoCollapse(state, clock.now())).toBe(state);
  });

  test("collapses once at 7 days, and an expanded project stays open until new activity", () => {
    const clock = fakeClock(T0);
    let state: CollapseState = { collapsed: false, lastActivityAt: iso(T0), autoCollapsedActivityAt: null };

    clock.advance(7 * DAY);
    state = applyAutoCollapse(state, clock.now());
    expect(state).toEqual({ collapsed: true, lastActivityAt: iso(T0), autoCollapsedActivityAt: iso(T0) });

    // The user expands it again: it does not collapse, not even weeks later.
    state = { ...state, collapsed: false };
    clock.advance(30 * DAY);
    expect(applyAutoCollapse(state, clock.now())).toBe(state);

    // New activity re-arms the rule: 7 days after it, it collapses again.
    state = { ...state, lastActivityAt: iso(clock.now()) };
    clock.advance(6 * DAY);
    expect(applyAutoCollapse(state, clock.now()).collapsed).toBe(false);
    clock.advance(DAY);
    const next = applyAutoCollapse(state, clock.now());
    expect(next.collapsed).toBe(true);
    expect(next.autoCollapsedActivityAt).toBe(state.lastActivityAt);
  });

  test("an already collapsed project is left alone", () => {
    const state: CollapseState = { collapsed: true, lastActivityAt: iso(T0), autoCollapsedActivityAt: null };
    expect(applyAutoCollapse(state, T0 + 100 * DAY)).toBe(state);
  });
});

describe("sortProjects", () => {
  const base = { createdAt: iso(T0) };
  test("pinned first in pin order, then the others by activity", () => {
    const projects = [
      { ...base, name: "old", pinned: false, pinnedAt: null, lastActivityAt: iso(T0 + DAY) },
      { ...base, name: "pin-second", pinned: true, pinnedAt: iso(T0 + 5 * DAY), lastActivityAt: iso(T0) },
      { ...base, name: "recent", pinned: false, pinnedAt: null, lastActivityAt: iso(T0 + 9 * DAY) },
      { ...base, name: "pin-first", pinned: true, pinnedAt: iso(T0 + 2 * DAY), lastActivityAt: iso(T0 + 20 * DAY) },
    ];
    expect(sortProjects(projects).map((project) => project.name)).toEqual(["pin-first", "pin-second", "recent", "old"]);
  });
});
