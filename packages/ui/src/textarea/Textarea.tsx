import type { ComponentProps, JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, omit, Show } from "solid-js";
import { callHandler } from "../base/events.ts";
import { Field, type FieldMessageProps, hasFieldMessage } from "../field/index.ts";

export interface TextareaProps extends Omit<ComponentProps<"textarea">, "children">, FieldMessageProps {
  readonly mono?: boolean;
  /** Shows "length/maxLength" inside the control. Needs `maxlength`. */
  readonly showCount?: boolean;
}

/** Long text: starts at 5 lines, grows while you type and scrolls after 16 (design/guide-campo.html). */
export function Textarea(props: TextareaProps): JSX.Element {
  const generated = createUniqueId();
  const id = createMemo(() => (typeof props.id === "string" ? props.id : `textarea-${generated}`));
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
    "class",
    "id",
    "onInput",
  );
  const onInput: JSX.InputEventHandler<HTMLTextAreaElement, InputEvent> = (event) => {
    setTyped(event.currentTarget.value.length);
    callHandler(props.onInput as JSX.EventHandlerUnion<HTMLTextAreaElement, InputEvent> | undefined, event);
  };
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
      <div
        class={[
          "text",
          "area",
          {
            mono: props.mono === true,
            err: props.error !== undefined,
            warn: props.error === undefined && props.warning !== undefined,
          },
          props.class,
        ]}
        aria-disabled={props.disabled === true ? "true" : undefined}
      >
        <textarea
          {...rest}
          id={id()}
          class="text-control"
          rows={props.rows ?? 5}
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
    </Field>
  );
}
