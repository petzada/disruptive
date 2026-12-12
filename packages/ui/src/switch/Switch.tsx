import { Switch as KSwitch } from "@kobalte/core/switch";
import type { JSX } from "@solidjs/web";
import { omit, Show } from "solid-js";

export interface SwitchProps {
  readonly checked?: boolean;
  readonly defaultChecked?: boolean;
  readonly onChange?: (checked: boolean) => void;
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

/** On/off switch (Kobalte, role="switch"). Space toggles; takes effect at once, no Save button. */
export function Switch(props: SwitchProps): JSX.Element {
  const rest = omit(props, "label", "description", "class", "aria-label");
  return (
    <KSwitch {...rest} class={["switch", props.class]}>
      <KSwitch.Input class="switch-input" aria-label={props["aria-label"]} />
      <KSwitch.Control class="switch-control">
        <KSwitch.Thumb class="switch-thumb" />
      </KSwitch.Control>
      <Show when={props.label !== undefined || props.description !== undefined}>
        <span class="choice-text">
          <Show when={props.label !== undefined}>
            <KSwitch.Label class="choice-label">{props.label}</KSwitch.Label>
          </Show>
          <Show when={props.description !== undefined}>
            <KSwitch.Description class="choice-description">{props.description}</KSwitch.Description>
          </Show>
        </span>
      </Show>
    </KSwitch>
  );
}
