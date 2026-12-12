import { describe, expect, test } from "bun:test";

import { initialFollow, isNearEnd, jumpToEnd, onScroll, unseenCount } from "../src/lib/thread/follow.ts";

const at = (scrollTop: number, scrollHeight = 2000, clientHeight = 500) => ({ scrollTop, scrollHeight, clientHeight });

describe("scroll rule", () => {
  test("near the end counts as the end", () => {
    expect(isNearEnd(at(1500))).toBe(true);
    expect(isNearEnd(at(1460))).toBe(true);
    expect(isNearEnd(at(1400))).toBe(false);
  });

  test("follows by default; content growing below does not stop it", () => {
    let state = initialFollow();
    state = onScroll(state, at(1500), 3);
    // More content arrived (scrollHeight grew) without the user scrolling: still following.
    state = onScroll(state, at(1500, 2600), 4);
    expect(state.following).toBe(true);
    expect(unseenCount(state, 5)).toBe(0);
  });

  test("scrolling up stops following and counts what arrives since", () => {
    let state = onScroll(initialFollow(), at(1500), 10);
    state = onScroll(state, at(900), 10);
    expect(state.following).toBe(false);
    expect(unseenCount(state, 10)).toBe(0);
    expect(unseenCount(state, 13)).toBe(3);
    // Scrolling down a bit, still far from the end: still not following.
    state = onScroll(state, at(1000), 13);
    expect(state.following).toBe(false);
  });

  test("coming back to the end, by hand or with Ir para o fim, follows again", () => {
    let state = onScroll(onScroll(initialFollow(), at(1500), 10), at(200), 10);
    expect(onScroll(state, at(1495), 12).following).toBe(true);
    state = jumpToEnd(state, 12);
    expect(state.following).toBe(true);
    expect(unseenCount(state, 12)).toBe(0);
  });
});
