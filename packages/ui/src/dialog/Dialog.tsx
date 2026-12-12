import { Dialog as KDialog } from "@kobalte/core/dialog";
import type { JSX } from "@solidjs/web";
import { createEffect, Show } from "solid-js";

export interface DialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** A question with the name of the thing ("Apagar a Tess · QA?"). */
  readonly title: JSX.Element;
  /** What is lost and what stays. */
  readonly description?: JSX.Element | undefined;
  /** Extra content between the text and the buttons (a field, an error notice). */
  readonly children?: JSX.Element | undefined;
  /**
   * The buttons, secondary first (left): with nothing focusable before them it gets the focus on
   * open, so Enter never confirms by accident. The action names itself ("Apagar bot"), never "OK".
   */
  readonly actions: JSX.Element;
  /** False while the action runs: Esc and clicking outside don't close. Default: true. */
  readonly dismissible?: boolean | undefined;
  readonly class?: JSX.ClassValue | undefined;
}

/**
 * Confirmation dialog (Kobalte Dialog, role="alertdialog"), only for what loses work or can't be
 * undone (design/guide-dialogo.html). The scrim darkens and locks the app; focus stays inside and
 * goes back to the trigger on close. Esc and clicking outside cancel.
 */
export function Dialog(props: DialogProps): JSX.Element {
  const guard = (event: Event): void => {
    if (props.dismissible === false) event.preventDefault();
  };
  // Opened from outside (no Kobalte trigger): remember what had focus to give it back on close.
  let returnTo: HTMLElement | undefined;
  createEffect(
    () => props.open,
    (open) => {
      if (open && document.activeElement instanceof HTMLElement) returnTo = document.activeElement;
    },
  );
  const restoreFocus = (event: Event): void => {
    event.preventDefault();
    if (returnTo?.isConnected === true) returnTo.focus({ preventScroll: true });
    returnTo = undefined;
  };
  return (
    <KDialog open={props.open} onOpenChange={(open: boolean) => props.onOpenChange(open)} modal>
      <KDialog.Portal>
        <KDialog.Overlay class="scrim" />
        <div class="dialog-position">
          <KDialog.Content
            class={["dialog", props.class]}
            role="alertdialog"
            onEscapeKeyDown={guard}
            onPointerDownOutside={guard}
            onFocusOutside={guard}
            onInteractOutside={guard}
            onCloseAutoFocus={restoreFocus}
          >
            <KDialog.Title as="h2">{props.title}</KDialog.Title>
            <Show when={props.description !== undefined}>
              <KDialog.Description as="p">{props.description}</KDialog.Description>
            </Show>
            {props.children}
            <div class="form-foot">{props.actions}</div>
          </KDialog.Content>
        </div>
      </KDialog.Portal>
    </KDialog>
  );
}
