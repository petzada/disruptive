import type { ComponentProps, JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, omit, Show } from "solid-js";
import { callHandler } from "../base/events.ts";
import { Field, type FieldMessageProps, hasFieldMessage } from "../field/index.ts";

export interface InputProps extends Omit<ComponentProps<"input">, "children">, FieldMessageProps {
  /** Paths, commands and keys, in 12px mono. */
  readonly mono?: boolean;
  /** Shows "length/maxLength" inside the control. Needs `maxlength`. */
  readonly showCount?: boolean;
  /** A secondary button beside the control that acts on it ("Trocar", "Colar"). Same height. */
  readonly trailing?: JSX.Element;
}

/** One-line text field: label, control and one line below (design/guide-campo.html). */
export function Input(props: InputProps): JSX.Element {
  const generated = createUniqueId();
  const id = createMemo(() => (typeof props.id === "string" ? props.id : `input-${generated}`));
  const messageId = createMemo(() => `${id()}-msg`);
  const [typed, setTyped] = createSignal(0);
  const length = createMemo(() => (typeof props.value === "string" ? props.value.length : typed()));
  const rest = omit(
    props,
    "label",
    "optional",
    "help",
    "error",
    "warning",
    "mono",
    "showCount",
    "trailing",
    "class",
    "id",
    "onInput",
  );
  const onInput: JSX.InputEventHandler<HTMLInputElement, InputEvent> = (event) => {
    setTyped(event.currentTarget.value.length);
    callHandler(props.onInput as JSX.EventHandlerUnion<HTMLInputElement, InputEvent> | undefined, event);
  };
  const control = (): JSX.Element => (
    <div
      class={[
        "text",
        {
          mono: props.mono === true,
          err: props.error !== undefined,
          warn: props.error === undefined && props.warning !== undefined,
        },
        props.class,
      ]}
      aria-disabled={props.disabled === true ? "true" : undefined}
    >
      <input
        {...rest}
        id={id()}
        class="text-control"
        aria-invalid={props.error !== undefined ? "true" : undefined}
        aria-describedby={hasFieldMessage(props) ? messageId() : undefined}
        onInput={onInput}
      />
      <Show when={props.showCount === true && props.maxlength !== undefined}>
        <span class="count" aria-hidden="true">
          {length()}/{props.maxlength}
        </span>
      </Show>
    </div>
  );
  return (
    <Field
      controlId={id()}
      messageId={messageId()}
      label={props.label}
      optional={props.optional}
      help={props.help}
      error={props.error}
      warning={props.warning}
    >
      <Show when={props.trailing !== undefined} fallback={control()}>
        <div class="field-row">
          {control()}
          {props.trailing}
        </div>
      </Show>
    </Field>
  );
}
