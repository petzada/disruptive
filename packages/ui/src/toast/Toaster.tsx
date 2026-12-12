import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { Button } from "../button/index.ts";
import { IconButton } from "../icon-button/index.ts";
import type { Toaster as ToasterState, ToastState } from "./toaster.ts";

export interface ToasterProps {
  readonly toaster: ToasterState;
  /** Accessible name of the region ("Notificações"). */
  readonly label: string;
  /** Accessible name of the close button ("Fechar"). */
  readonly dismissLabel: string;
}

export interface ToastProps {
  readonly toast: ToastState;
  readonly toaster: ToasterState;
  readonly dismissLabel: string;
}

/** One toast: dark in the light theme and light in the dark one, strong shadow (design/guide-avisos.html). */
export function Toast(props: ToastProps): JSX.Element {
  const seconds = (): number => Math.ceil(props.toast.remaining / 1000);
  return (
    <div
      class={["toast", { danger: props.toast.tone === "danger", leaving: props.toast.leaving }]}
      onPointerEnter={() => props.toaster.pause(props.toast.id)}
      onPointerLeave={() => props.toaster.resume(props.toast.id)}
      onFocusIn={() => props.toaster.pause(props.toast.id)}
      onFocusOut={() => props.toaster.resume(props.toast.id)}
    >
      <span>{props.toast.message}</span>
      <Show when={props.toast.action}>
        {(action) => (
          <Button size="sm" loading={props.toast.busy} onClick={() => void props.toaster.run(props.toast.id, "action")}>
            {action().label}
            <Show when={Number.isFinite(props.toast.remaining)}>
              {" · "}
              <span class="t">{seconds()}s</span>
            </Show>
          </Button>
        )}
      </Show>
      <Show when={props.toast.secondary}>
        {(secondary) => (
          <Button size="sm" onClick={() => void props.toaster.run(props.toast.id, "secondary")}>
            {secondary().label}
          </Button>
        )}
      </Show>
      <Show when={props.toast.dismissible}>
        <IconButton
          icon="x"
          size="sm"
          variant="secondary"
          label={props.dismissLabel}
          tooltip={false}
          onClick={() => props.toaster.dismiss(props.toast.id)}
        />
      </Show>
    </div>
  );
}

/**
 * The toast region: at the bottom of the window, centered above the composer; newest at the bottom,
 * at most 3. Only to confirm something you did, almost always with "Desfazer". Announced politely.
 */
export function Toaster(props: ToasterProps): JSX.Element {
  return (
    <section class="toaster" aria-label={props.label}>
      <div class="toasts" role="status" aria-live="polite">
        <For each={props.toaster.toasts}>
          {(toast) => <Toast toast={toast} toaster={props.toaster} dismissLabel={props.dismissLabel} />}
        </For>
      </div>
    </section>
  );
}
