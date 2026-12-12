import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";

export interface SpinnerProps {
  /** Announced to screen readers ("Carregando"). Without it the spinner is decorative. */
  readonly label?: string | undefined;
  readonly class?: JSX.ClassValue | undefined;
}

/**
 * Only for what is running. Waiting for the user uses the amber hand, never the spinner (DESIGN.md).
 * Stops turning with "reduce motion".
 */
export function Spinner(props: SpinnerProps): JSX.Element {
  return (
    <Show when={props.label} fallback={<span class={["spin", props.class]} aria-hidden="true" />}>
      {(label) => (
        <span role="status" class="spin-status">
          <span class={["spin", props.class]} aria-hidden="true" />
          <span class="visually-hidden">{label()}</span>
        </span>
      )}
    </Show>
  );
}
