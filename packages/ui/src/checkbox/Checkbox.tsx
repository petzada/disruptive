import { Checkbox as KCheckbox } from "@kobalte/core/checkbox";
import type { JSX } from "@solidjs/web";
import { omit, Show } from "solid-js";
import { Icon } from "../icon/index.ts";

export interface CheckboxProps {
  readonly checked?: boolean;
  readonly defaultChecked?: boolean;
  readonly onChange?: (checked: boolean) => void;
  /** Some, not all, of a group are checked. */
  readonly indeterminate?: boolean;
  readonly disabled?: boolean;
  readonly name?: string;
  readonly value?: string;
  /** Visible label. Without it, pass `aria-label`. */
  readonly label?: JSX.Element | undefined;
  readonly "aria-label"?: string | undefined;
  /** One line below the label. */
  readonly description?: JSX.Element | undefined;
  readonly class?: JSX.ClassValue | undefined;
}

/** Checkbox (Kobalte). Space toggles; the label toggles too. */
export function Checkbox(props: CheckboxProps): JSX.Element {
  const rest = omit(props, "label", "description", "class", "aria-label");
  return (
    <KCheckbox {...rest} class={["checkbox", props.class]}>
      <KCheckbox.Input class="checkbox-input" aria-label={props["aria-label"]} />
      <KCheckbox.Control class="checkbox-control">
        <KCheckbox.Indicator class="checkbox-indicator">
          <Show when={props.indeterminate === true} fallback={<Icon name="check" />}>
            <Icon name="minus" />
          </Show>
        </KCheckbox.Indicator>
      </KCheckbox.Control>
      <Show when={props.label !== undefined || props.description !== undefined}>
        <span class="choice-text">
          <Show when={props.label !== undefined}>
            <KCheckbox.Label class="choice-label">{props.label}</KCheckbox.Label>
          </Show>
          <Show when={props.description !== undefined}>
            <KCheckbox.Description class="choice-description">{props.description}</KCheckbox.Description>
          </Show>
        </span>
      </Show>
    </KCheckbox>
  );
}
