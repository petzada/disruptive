import type { ComponentProps, JSX } from "@solidjs/web";
import { omit, Show } from "solid-js";
import { callHandler } from "../base/events.ts";
import { Icon, type IconName } from "../icon/index.ts";
import { Kbd } from "../kbd/index.ts";

/** Principal (anil), secundário (borda neutra), fantasma (sem borda) e perigo (só no último passo de um diálogo). */
export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
/** 32px (padrão) e 28px (dentro de cartões, avisos e barras). */
export type ButtonSize = "md" | "sm";

export interface ButtonProps extends ComponentProps<"button"> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  /** Keeps the exact width: the label stays in place, invisible, under a spinner. Clicks are ignored. */
  readonly loading?: boolean;
  /** Toggle button (secondary or ghost): sets `aria-pressed` and the selected look. */
  readonly pressed?: boolean;
  /** Secondary with red text: opens a confirmation ("Apagar bot…"). */
  readonly destructive?: boolean;
  /** Leading Tabler icon. */
  readonly icon?: IconName;
  /** Keyboard shortcut shown inside the button (only the main action of a card). */
  readonly shortcut?: string;
}

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: "btn-pri",
  secondary: "btn-sec",
  ghost: "btn-ghost",
  danger: "btn-danger",
};

export function buttonClass(variant: ButtonVariant | undefined, size: ButtonSize | undefined): JSX.ClassValue {
  return ["btn", VARIANT_CLASS[variant ?? "secondary"], { "btn-sm": size === "sm" }];
}

export function Button(props: ButtonProps): JSX.Element {
  const rest = omit(
    props,
    "variant",
    "size",
    "loading",
    "pressed",
    "destructive",
    "icon",
    "shortcut",
    "class",
    "children",
    "type",
    "onClick",
  );
  const onClick: JSX.EventHandler<HTMLButtonElement, MouseEvent> = (event) => {
    if (props.loading === true) {
      event.preventDefault();
      return;
    }
    callHandler(props.onClick, event);
  };
  return (
    <button
      {...rest}
      type={props.type ?? "button"}
      class={[
        buttonClass(props.variant, props.size),
        { "is-loading": props.loading === true, danger: props.destructive === true },
        props.class,
      ]}
      aria-pressed={props.pressed === undefined ? undefined : props.pressed ? "true" : "false"}
      aria-busy={props.loading === true ? "true" : undefined}
      onClick={onClick}
    >
      <Show when={props.icon}>{(name) => <Icon name={name()} />}</Show>
      <Show when={props.children !== undefined}>
        <span class="btn-label">{props.children}</span>
      </Show>
      <Show when={props.shortcut}>{(keys) => <Kbd>{keys()}</Kbd>}</Show>
    </button>
  );
}
