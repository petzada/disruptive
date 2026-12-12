import type { ComponentProps, JSX } from "@solidjs/web";
import { omit } from "solid-js";

export type KbdProps = ComponentProps<"kbd">;

/** Keyboard shortcut ("Ctrl ↵"). */
export function Kbd(props: KbdProps): JSX.Element {
  const rest = omit(props, "class", "children");
  return (
    <kbd {...rest} class={["kbd", props.class]}>
      {props.children}
    </kbd>
  );
}
