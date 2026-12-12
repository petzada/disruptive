import { Dialog as KDialog } from "@kobalte/core/dialog";
import type { JSX } from "@solidjs/web";
import { createEffect, Show } from "solid-js";

import { IconButton } from "../icon-button/index.ts";

export interface LightboxProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The image; nothing while it loads (`loading` shows in its place). */
  readonly src: string | undefined;
  /** Text alternative of the image, also the accessible name of the dialog. */
  readonly alt: string;
  /** Accessible name of the close button ("Fechar"). */
  readonly closeLabel: string;
  /** In place of the image while `src` is missing (a spinner, an error). */
  readonly fallback?: JSX.Element | undefined;
}

/**
 * Enlarged view of an image (an attachment in the timeline): the scrim darkens the app, the image
 * fits the window, Esc, clicking outside or the X close it, and the focus goes back to what opened it.
 */
export function Lightbox(props: LightboxProps): JSX.Element {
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
          <KDialog.Content class="lightbox" aria-label={props.alt} onCloseAutoFocus={restoreFocus}>
            <Show when={props.src} fallback={<div class="lightbox-fallback">{props.fallback}</div>}>
              {(src) => <img class="lightbox-img" src={src()} alt={props.alt} />}
            </Show>
            <IconButton
              class="lightbox-close"
              variant="secondary"
              size="sm"
              icon="x"
              label={props.closeLabel}
              tooltip={false}
              onClick={() => props.onOpenChange(false)}
            />
          </KDialog.Content>
        </div>
      </KDialog.Portal>
    </KDialog>
  );
}
