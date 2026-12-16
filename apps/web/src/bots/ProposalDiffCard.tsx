/**
 * Instruction proposal card of the Decisões screen (spec M3-07 [3.7.2], M2-06): the before/after diff of the
 * bot's instructions, Aceitar (Ctrl ↵) and Recusar. Accepting applies `after` once on the server; an obsolete
 * proposal (the instructions changed meanwhile) shows a warning and never overwrites anything.
 *
 * Every text from the server is rendered as text, never as HTML.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createUniqueId, For, Match, Show, Switch } from "solid-js";
import { type DecisionAction, type DecisionItem, type DecisionNotice, lineDiff } from "../lib/bots/decisions.ts";

type InstructionItem = Extract<DecisionItem, { kind: "instruction_proposal" }>;

export interface ProposalDiffCardProps {
  readonly item: InstructionItem;
  readonly botName: string;
  readonly pending: boolean;
  readonly offline: boolean;
  readonly submitting: DecisionAction | undefined;
  readonly notice: DecisionNotice | undefined;
  readonly onDecide: (action: DecisionAction) => void;
}

const SIGN = { same: " ", add: "+", del: "−" } as const;
const LABEL = {
  same: "decisions.instruction.unchanged",
  add: "decisions.instruction.added",
  del: "decisions.instruction.removed",
} as const satisfies Record<keyof typeof SIGN, TranslationKey>;

export function ProposalDiffCard(props: ProposalDiffCardProps): JSX.Element {
  const i18n = useI18n();
  const titleId = `proposal-${createUniqueId()}`;
  const diff = createMemo(() => lineDiff(props.item.before, props.item.after));
  const busy = () => props.submitting !== undefined;
  const obsolete = () => props.item.state === "obsolete" || props.notice === "obsolete";
  return (
    <section
      class={["card", "approval", "proposal", { resolved: !props.pending }]}
      aria-labelledby={titleId}
      data-decision-kind="instruction_proposal"
      data-decision-state={props.item.state}
    >
      <div class="card-head">
        <Icon name="file-diff" />
        <b id={titleId} class="approval-title">
          {i18n.t("decisions.instruction.title", { bot: props.botName })}
        </b>
        <span class="head-end">
          <span class="cap">{i18n.t(`decisions.state.${props.item.state}` as TranslationKey)}</span>
        </span>
      </div>
      <div class="card-body">
        <Show when={obsolete()}>
          <div class="notice warn dc-notice" role="status">
            <Icon name="alert-triangle" />
            <span>{i18n.t("decisions.notice.obsolete")}</span>
          </div>
        </Show>
        <p class="cap dc-legend">{i18n.t("decisions.instruction.legend")}</p>
        <ol class="dc-diff" aria-label={i18n.t("decisions.instruction.diff")}>
          <For each={diff()} keyed={false}>
            {(line) => (
              <li class={["dc-diff-line", `is-${line().kind}`]}>
                <span class="dc-diff-sign" aria-hidden="true">
                  {SIGN[line().kind]}
                </span>
                <span class="visually-hidden">{i18n.t(LABEL[line().kind])} </span>
                <span class="dc-diff-text">{line().text}</span>
              </li>
            )}
          </For>
        </ol>
        <Show when={props.notice === "conflict" || props.notice === "failed" || props.notice === "gone"}>
          <div class={["notice", "dc-notice", { danger: props.notice === "failed" }]} role="status">
            <Icon name="alert-circle" />
            <span>{i18n.t(`decisions.notice.${props.notice ?? "failed"}` as TranslationKey)}</span>
          </div>
        </Show>
        <div class="card-actions">
          <Switch>
            <Match when={props.pending && !obsolete()}>
              <Button
                variant="primary"
                shortcut={i18n.t("decisions.actions.keys")}
                aria-keyshortcuts="Control+Enter"
                loading={props.submitting === "accept"}
                disabled={props.offline || busy()}
                onClick={() => props.onDecide("accept")}
              >
                {i18n.t("decisions.actions.accept")}
              </Button>
              <Button
                variant="secondary"
                loading={props.submitting === "reject"}
                disabled={props.offline || busy()}
                onClick={() => props.onDecide("reject")}
              >
                {i18n.t("decisions.actions.reject")}
              </Button>
            </Match>
            <Match when={true}>
              <span class="cap approval-result">{i18n.t(`decisions.state.${props.item.state}` as TranslationKey)}</span>
            </Match>
          </Switch>
        </div>
      </div>
    </section>
  );
}
