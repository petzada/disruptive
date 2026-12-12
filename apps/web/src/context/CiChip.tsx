/**
 * The CI of the thread's PR in the thread header (spec m1/07 §CI e reviews: "a aba Contexto e o
 * cabeçalho mostram o estado do CI"): running, passed or failed, or "Mergeada" once merged. Clicking
 * opens the right panel, where the Context tab has the checks and "Corrigir". Nothing without a PR or
 * without checks on an open PR.
 */
import type { ThreadPr } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, type IconName, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, Show } from "solid-js";

import { ciOf } from "../lib/context/state.ts";
import "./context.css";

type ChipKind = "pending" | "passing" | "failing" | "merged" | "closed";

const ICONS: Record<Exclude<ChipKind, "pending">, IconName> = {
  passing: "circle-check",
  failing: "circle-x",
  merged: "git-pull-request",
  closed: "git-pull-request",
};

/** What the chip shows for a PR summary, or undefined for no chip. */
export function ciChipKind(pr: ThreadPr | undefined): ChipKind | undefined {
  if (pr === undefined) return undefined;
  if (pr.state === "merged") return "merged";
  if (pr.state === "closed") return "closed";
  return ciOf(pr);
}

export function CiChip(props: { readonly pr: ThreadPr | undefined; readonly onOpen?: () => void }): JSX.Element {
  const i18n = useI18n();
  const kind = createMemo(() => ciChipKind(props.pr));
  return (
    <Show when={kind()}>
      {(current) => {
        const label = () => i18n.t(`thread.ci.${current()}` as TranslationKey);
        return (
          <button
            type="button"
            class={["chip", "ci-chip", current()]}
            title={i18n.t("thread.ci.hint", { number: props.pr?.number ?? 0, state: label() })}
            onClick={() => props.onOpen?.()}
          >
            <Show when={current() !== "pending"} fallback={<Spinner />}>
              <Icon name={ICONS[current() as Exclude<ChipKind, "pending">]} />
            </Show>
            <span>{label()}</span>
          </button>
        );
      }}
    </Show>
  );
}
