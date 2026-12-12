import type { JSX } from "@solidjs/web";
import { omit, Show } from "solid-js";
import { withInjected } from "../base/events.ts";
import { Button, type ButtonProps } from "../button/index.ts";
import type { IconName } from "../icon/index.ts";
import { Tooltip, type TooltipPlacement } from "../tooltip/index.ts";

export interface IconButtonProps
  extends Omit<ButtonProps, "icon" | "children" | "shortcut" | "destructive" | "aria-label"> {
  readonly icon: IconName;
  /** Accessible name (aria-label). Also the hover hint, unless `tooltip` is false. */
  readonly label: string;
  /** Shows `label` as a hint on hover and keyboard focus. Default: true. */
  readonly tooltip?: boolean;
  readonly tooltipPlacement?: TooltipPlacement;
  /** Controlled hint visibility (the gallery uses it to show the hint). */
  readonly tooltipOpen?: boolean | undefined;
}

/** Square button with an icon only. Always named (aria-label) and hinted (DESIGN: guia de botões). */
export function IconButton(props: IconButtonProps): JSX.Element {
  const rest = omit(props, "icon", "label", "tooltip", "tooltipPlacement", "tooltipOpen", "class", "variant");
  const button = (extra: Record<string, unknown>): JSX.Element => (
    <Button
      {...rest}
      {...withInjected(extra, props as unknown as Record<string, unknown>)}
      variant={props.variant ?? "ghost"}
      icon={props.icon}
      aria-label={props.label}
      class={["btn-icon", props.class]}
    />
  );
  return (
    <Show when={props.tooltip !== false} fallback={button({})}>
      <Tooltip content={props.label} placement={props.tooltipPlacement ?? "top"} open={props.tooltipOpen}>
        {(trigger) => button(trigger)}
      </Tooltip>
    </Show>
  );
}
