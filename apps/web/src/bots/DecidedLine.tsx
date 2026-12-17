/**
 * Record of a decided card in the DM (#359, design/guide-proposta.html, state "Resolvido"): one line with the
 * state icon, the kind and a short summary, with no action. The line is a native disclosure (`<details>`), so the
 * content opens with Enter or Space and the card never offers a button once decided.
 */
import type { I18n } from "@disruptive/i18n";
import { Icon, type IconName } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect } from "solid-js";

export interface DecidedLineProps {
  readonly icon: IconName;
  readonly kind: string;
  readonly summary: string;
  /** What happened and, when known, when ("Aceita às 14:22"). */
  readonly meta: string;
  /** Id for the kind, when the card is labelled by it (`aria-labelledby`). */
  readonly labelId?: string | undefined;
  readonly children?: JSX.Element;
}

export function DecidedLine(props: DecidedLineProps): JSX.Element {
  return (
    <details class="decided">
      <summary class="card-head decided-head">
        <Icon name={props.icon} class="decided-icon" />
        <b id={props.labelId} class="decided-kind">
          {props.kind}
        </b>
        <span class="ellipsis decided-summary">{props.summary}</span>
        <span class="head-end">
          <span class="cap decided-meta">{props.meta}</span>
          <Icon name="chevron-down" class="decided-chev" />
        </span>
      </summary>
      <div class="card-body decided-body">{props.children}</div>
    </details>
  );
}

/**
 * Keeps keyboard focus on the card when its actions disappear because it was decided (here or by an event), the
 * same rule as the approval card: only when the focus was inside the card or was lost with the removed button.
 * Returns the ref for the card container, which needs `tabindex="-1"`.
 */
export function useDecidedFocus(pending: () => boolean): (el: HTMLElement) => void {
  let container: HTMLElement | undefined;
  let inside = false;
  const onFocusIn = () => {
    inside = true;
  };
  // A removed button may blur with no next target: that loss still counts as being inside.
  const onFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget;
    if (next instanceof Node && container?.contains(next) !== true) inside = false;
  };
  createEffect(
    () => pending(),
    (isPending, wasPending) => {
      if (wasPending !== true || isPending || container === undefined) return;
      const active = document.activeElement;
      const lost = active === null || active === document.body;
      if (container.contains(active) || (lost && inside)) queueMicrotask(() => container?.focus());
    },
  );
  return (el) => {
    container?.removeEventListener("focusin", onFocusIn);
    container?.removeEventListener("focusout", onFocusOut);
    container = el;
    el.addEventListener("focusin", onFocusIn);
    el.addEventListener("focusout", onFocusOut);
  };
}

/** "Aceita" or, with the decision time, "Aceita às 14:22". */
export function decidedMeta(i18n: I18n, state: string, decidedAt: string | undefined): string {
  const ms = decidedAt === undefined ? Number.NaN : Date.parse(decidedAt);
  if (Number.isNaN(ms)) return state;
  return i18n.t("decisions.dm.decidedAt", { state, time: i18n.format.time(new Date(ms)) });
}
