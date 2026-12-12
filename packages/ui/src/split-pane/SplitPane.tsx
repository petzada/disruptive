import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId } from "solid-js";
import { clamp, readSize, writeSize } from "./storage.ts";

/** horizontal: panes side by side (vertical divider). vertical: panes stacked (horizontal divider). */
export type SplitOrientation = "horizontal" | "vertical";

export interface SplitPaneProps {
  readonly orientation?: SplitOrientation | undefined;
  /** Which pane has the size: the first ("start", default) or the second ("end"). The other takes the rest. */
  readonly sized?: "start" | "end" | undefined;
  /**
   * Controlled size in px. With it, the pane only changes through `onResize`. Without it, the pane
   * keeps its own size, starting from `storageKey`'s stored value or `defaultSize`.
   */
  readonly size?: number | undefined;
  readonly defaultSize?: number | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  /** Arrow key step in px (Shift: 4×). Default 16. */
  readonly step?: number | undefined;
  /** localStorage key: the size is read from it on mount and written at the end of each resize. */
  readonly storageKey?: string | undefined;
  /** Every change (drag, keys). */
  readonly onResize?: ((size: number) => void) | undefined;
  /** End of a drag, and each key press. */
  readonly onResizeEnd?: ((size: number) => void) | undefined;
  /** Accessible name of the divider ("Redimensionar painel"). */
  readonly label: string;
  readonly start: JSX.Element;
  readonly end: JSX.Element;
  readonly class?: JSX.ClassValue | undefined;
}

const DEFAULTS = { size: 320, min: 160, max: 640, step: 16 } as const;

/**
 * Two panes with a divider you drag with the mouse or move with the keyboard (role="separator"):
 * arrows resize by `step` (Shift for 4×), Home and End go to `min` and `max`. Size is in px of the
 * `sized` pane and persists in localStorage when `storageKey` is given.
 */
export function SplitPane(props: SplitPaneProps): JSX.Element {
  const id = createUniqueId();
  const min = createMemo(() => props.min ?? DEFAULTS.min);
  const max = createMemo(() => Math.max(props.max ?? DEFAULTS.max, min()));
  const [own, setOwn] = createSignal(() => readSize(props.storageKey) ?? props.defaultSize ?? DEFAULTS.size);
  const size = createMemo(() => clamp(props.size ?? own(), min(), max()));
  const [dragging, setDragging] = createSignal(false);
  const horizontal = createMemo(() => (props.orientation ?? "horizontal") === "horizontal");
  const sign = createMemo(() => ((props.sized ?? "start") === "start" ? 1 : -1));

  const commit = (next: number, final: boolean): void => {
    const value = clamp(Math.round(next), min(), max());
    if (props.size === undefined) setOwn(value);
    props.onResize?.(value);
    if (final) {
      writeSize(props.storageKey, value);
      props.onResizeEnd?.(value);
    }
  };

  let origin = 0;
  let startSize = 0;
  const coordinate = (event: PointerEvent): number => (horizontal() ? event.clientX : event.clientY);

  const onPointerDown: JSX.EventHandler<HTMLDivElement, PointerEvent> = (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.currentTarget.focus();
    origin = coordinate(event);
    startSize = size();
    setDragging(true);
  };
  const onPointerMove: JSX.EventHandler<HTMLDivElement, PointerEvent> = (event) => {
    if (!dragging()) return;
    commit(startSize + (coordinate(event) - origin) * sign(), false);
  };
  const onPointerEnd: JSX.EventHandler<HTMLDivElement, PointerEvent> = (event) => {
    if (!dragging()) return;
    setDragging(false);
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    commit(startSize + (coordinate(event) - origin) * sign(), true);
  };

  const onKeyDown: JSX.EventHandler<HTMLDivElement, KeyboardEvent> = (event) => {
    const step = (props.step ?? DEFAULTS.step) * (event.shiftKey ? 4 : 1);
    const grow = horizontal() ? "ArrowRight" : "ArrowDown";
    const shrink = horizontal() ? "ArrowLeft" : "ArrowUp";
    let next: number | undefined;
    if (event.key === grow) next = size() + step * sign();
    else if (event.key === shrink) next = size() - step * sign();
    else if (event.key === "Home") next = min();
    else if (event.key === "End") next = max();
    if (next === undefined) return;
    event.preventDefault();
    commit(next, true);
  };

  const sizedStyle = createMemo(() => ({ "flex-basis": `${size()}px` }));

  return (
    <div
      class={[
        "split",
        horizontal() ? "split-horizontal" : "split-vertical",
        { "is-dragging": dragging() },
        props.class,
      ]}
    >
      <div
        id={`split-${id}-start`}
        class={["split-pane", { "split-sized": (props.sized ?? "start") === "start" }]}
        style={(props.sized ?? "start") === "start" ? sizedStyle() : undefined}
      >
        {props.start}
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: a focusable splitter is role="separator" (WAI-ARIA window splitter); <hr> can't take focus or keys. */}
      <div
        role="separator"
        tabindex={0}
        aria-label={props.label}
        aria-orientation={horizontal() ? "vertical" : "horizontal"}
        aria-controls={`split-${id}-${props.sized ?? "start"}`}
        aria-valuenow={size()}
        aria-valuemin={min()}
        aria-valuemax={max()}
        class="split-handle"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onKeyDown={onKeyDown}
      />
      <div
        id={`split-${id}-end`}
        class={["split-pane", { "split-sized": props.sized === "end" }]}
        style={props.sized === "end" ? sizedStyle() : undefined}
      >
        {props.end}
      </div>
    </div>
  );
}
