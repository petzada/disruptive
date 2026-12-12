import type { ComponentProps, JSX } from "@solidjs/web";
import { omit } from "solid-js";

export interface ScrollAreaProps extends ComponentProps<"div"> {
  /**
   * Names the region. When given, the area is focusable (tabindex 0), so the keyboard can scroll it
   * with the arrows and Page Up/Down even when nothing inside takes focus.
   */
  readonly label?: string | undefined;
  /** Which way it scrolls. Default: vertical. */
  readonly axis?: "vertical" | "horizontal" | "both" | undefined;
}

/** A native scroll container with the thin, quiet scrollbar of the design system. */
export function ScrollArea(props: ScrollAreaProps): JSX.Element {
  const rest = omit(props, "label", "axis", "class", "children");
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-label only goes with role="region", both set from `label`.
    <div
      {...rest}
      class={["scroll-area", `scroll-${props.axis ?? "vertical"}`, props.class]}
      role={props.label === undefined ? undefined : "region"}
      aria-label={props.label}
      tabindex={props.label === undefined ? undefined : 0}
    >
      {props.children}
    </div>
  );
}
