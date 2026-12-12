import type { JSX } from "@solidjs/web";
import { Match, Show, Switch } from "solid-js";
import { Icon } from "../icon/index.ts";

/** Label, help and message shared by Input, Textarea and Select (design/guide-campo.html). */
export interface FieldMessageProps {
  /** Label above the control, always visible. The placeholder never replaces it. */
  readonly label?: JSX.Element | undefined;
  /** Marks an optional field ("· opcional"), in gray after the label. Required fields have no mark. */
  readonly optional?: string | undefined;
  /** One line below: what the field is for. An error or warning takes its place. */
  readonly help?: JSX.Element | undefined;
  /** Blocks saving and says how to fix it. Show it only after the user tries to save. */
  readonly error?: JSX.Element | undefined;
  /** Doesn't block: warns and lets the user go on. */
  readonly warning?: JSX.Element | undefined;
}

export interface FieldProps extends FieldMessageProps {
  /** Id of the control, for the label. */
  readonly controlId: string;
  /** Id for the help/message line (the control's aria-describedby). */
  readonly messageId: string;
  readonly class?: JSX.ClassValue;
  readonly children: JSX.Element;
}

export function hasFieldMessage(props: FieldMessageProps): boolean {
  return props.error !== undefined || props.warning !== undefined || props.help !== undefined;
}

export function Field(props: FieldProps): JSX.Element {
  return (
    <div class={["field", props.class]}>
      <Show when={props.label !== undefined}>
        <label for={props.controlId}>
          {props.label}
          <Show when={props.optional}>{(optional) => <span class="opt"> {optional()}</span>}</Show>
        </label>
      </Show>
      {props.children}
      <Switch>
        <Match when={props.error !== undefined}>
          <div class="msg err" id={props.messageId}>
            <Icon name="alert-circle" />
            <span>{props.error}</span>
          </div>
        </Match>
        <Match when={props.warning !== undefined}>
          <div class="msg warn" id={props.messageId}>
            <Icon name="alert-triangle" />
            <span>{props.warning}</span>
          </div>
        </Match>
        <Match when={props.help !== undefined}>
          <div class="help" id={props.messageId}>
            {props.help}
          </div>
        </Match>
      </Switch>
    </div>
  );
}
