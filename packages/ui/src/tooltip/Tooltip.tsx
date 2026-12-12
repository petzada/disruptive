import { Tooltip as KTooltip, type TooltipTriggerRenderProps } from "@kobalte/core/tooltip";
import type { JSX } from "@solidjs/web";

export type TooltipPlacement = "top" | "bottom" | "left" | "right";

/** Props the trigger must spread on its focusable element (ref, pointer/focus handlers, aria-describedby). */
export type TooltipTriggerProps = TooltipTriggerRenderProps & Record<string, unknown>;

export interface TooltipProps {
  /** The hint. Short: one line, no actions. */
  readonly content: JSX.Element;
  readonly placement?: TooltipPlacement | undefined;
  /** Delay before showing on hover, in ms. Keyboard focus shows it right away. */
  readonly openDelay?: number;
  readonly disabled?: boolean;
  /** Controlled open state (rarely needed: the gallery uses it to show the hint). */
  readonly open?: boolean | undefined;
  /** Renders the trigger. Spread the given props on the focusable element. */
  readonly children: (trigger: TooltipTriggerProps) => JSX.Element;
}

/** Hint on hover and on keyboard focus (Kobalte Tooltip). Esc closes it. */
export function Tooltip(props: TooltipProps): JSX.Element {
  return (
    <KTooltip
      placement={props.placement ?? "top"}
      gutter={6}
      openDelay={props.openDelay ?? 500}
      closeDelay={0}
      disabled={props.disabled ?? false}
      {...(props.open === undefined ? {} : { open: props.open })}
    >
      <KTooltip.Trigger as={(trigger: TooltipTriggerProps) => props.children(trigger)} />
      <KTooltip.Portal>
        <KTooltip.Content class="tooltip">{props.content}</KTooltip.Content>
      </KTooltip.Portal>
    </KTooltip>
  );
}
