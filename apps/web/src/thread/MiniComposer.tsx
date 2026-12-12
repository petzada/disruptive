/**
 * Minimal composer, only to use and test the timeline: a text box, Enviar (Enter sends, Shift+Enter
 * breaks the line) and, while the agent works, Parar (or Esc twice). The real composer (anexos, @,
 * /, fila, seletor de modelo) is the 1.4.1 and replaces this component.
 */
import { useI18n } from "@disruptive/i18n";
import { Button, IconButton } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, Show } from "solid-js";

/** Two Esc within this window stop the agent. */
const DOUBLE_ESC_MS = 600;

export interface MiniComposerProps {
  readonly placeholder: string;
  readonly disabled?: boolean | undefined;
  /** The agent works: Parar appears next to Enviar (messages still go, to the queue). */
  readonly busy?: boolean | undefined;
  /** Resolves true when the message was accepted (the box is cleared then). */
  readonly onSend: (text: string) => Promise<boolean>;
  readonly onStop?: (() => void) | undefined;
  /** Rendered under the box (`ThreadFooter`). */
  readonly footer?: JSX.Element;
  /** Rendered above the box (the queue). */
  readonly header?: JSX.Element;
  readonly autofocus?: boolean | undefined;
  /**
   * Text put in the box, editable, each time it changes (the message of an issue, 1.7.4). Minimal
   * hook until the real composer (1.4.1) takes over this prop.
   */
  readonly initialText?: string | undefined;
}

export function MiniComposer(props: MiniComposerProps): JSX.Element {
  const i18n = useI18n();
  let input: HTMLTextAreaElement | undefined;
  const [hasText, setHasText] = createSignal(false);
  const [sending, setSending] = createSignal(false);
  let lastEsc = 0;

  // The DOM box is the outside world here: the prop only seeds it, the user edits from there.
  createEffect(
    () => props.initialText,
    (text) => {
      if (text === undefined || input === undefined) return;
      input.value = text;
      setHasText(text.trim() !== "");
      input.focus();
      input.setSelectionRange(0, 0);
      input.scrollTop = 0;
    },
  );

  const send = async () => {
    const text = input?.value.trim() ?? "";
    if (text === "" || sending() || props.disabled === true) return;
    setSending(true);
    try {
      const accepted = await props.onSend(text);
      if (accepted && input !== undefined) {
        input.value = "";
        setHasText(false);
      }
    } finally {
      setSending(false);
      input?.focus();
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void send();
      return;
    }
    if (event.key === "Escape" && props.busy === true && props.onStop !== undefined) {
      const now = Date.now();
      if (now - lastEsc <= DOUBLE_ESC_MS) {
        lastEsc = 0;
        event.preventDefault();
        props.onStop();
      } else lastEsc = now;
    }
  };

  return (
    <div class="composer-wrap">
      <div class="inner">
        {props.header}
        <div class={["composer", { disabled: props.disabled === true }]}>
          <textarea
            class="composer-input"
            rows={1}
            aria-label={i18n.t("thread.composer.label")}
            placeholder={props.placeholder}
            disabled={props.disabled === true}
            autofocus={props.autofocus === true}
            ref={(element) => {
              input = element;
            }}
            onInput={(event) => setHasText(event.currentTarget.value.trim() !== "")}
            onKeyDown={onKeyDown}
          />
          <div class="bar">
            <span class="bar-spacer" />
            <Show when={props.busy === true && props.onStop !== undefined}>
              <Button
                variant="secondary"
                size="sm"
                icon="player-stop"
                title={i18n.t("thread.composer.stopHint")}
                onClick={() => props.onStop?.()}
              >
                {i18n.t("thread.composer.stop")}
              </Button>
            </Show>
            <IconButton
              variant="primary"
              size="sm"
              icon="arrow-up"
              label={i18n.t("thread.composer.sendHint")}
              disabled={!hasText() || props.disabled === true}
              loading={sending()}
              onClick={() => void send()}
            />
          </div>
        </div>
        {props.footer}
      </div>
    </div>
  );
}
