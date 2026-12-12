import type { ComponentProps, JSX } from "@solidjs/web";
import { omit } from "solid-js";

/** neutral (gray), success ("novo"), danger ("apagado"), warn ("conflito"). */
export type BadgeTone = "neutral" | "success" | "danger" | "warn";

export interface BadgeProps extends ComponentProps<"span"> {
  readonly tone?: BadgeTone | undefined;
}

const TONE_CLASS: Record<BadgeTone, string | undefined> = {
  neutral: undefined,
  success: "new",
  danger: "del",
  warn: "conflict",
};

/** Small label next to an item (design/guide-painel.html). Color is never the only signal: say it in words. */
export function Badge(props: BadgeProps): JSX.Element {
  const rest = omit(props, "tone", "class", "children");
  return (
    <span {...rest} class={["badge", TONE_CLASS[props.tone ?? "neutral"], props.class]}>
      {props.children}
    </span>
  );
}
