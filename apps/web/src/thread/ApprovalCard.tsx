/**
 * The interactive approval card of the timeline (spec m1/03 §Permissão, screen 04, design/guide-cartao):
 * who asks and what (the command in mono), Aprovar (Ctrl ↵), Negar (Ctrl ⌫) and "Sempre permitir
 * isto neste projeto" (`remember`). A question of the agent (`AskUserQuestion`) shows its options and
 * a free answer, and Responder sends them.
 *
 * Four states with the same height (DESIGN.md 2026-12-03): pending (amber), approved, denied and
 * expired (gray, with who decided and when in place of the buttons). While an answer goes, the
 * pressed button spins and the others wait; if it fails, an inline notice and the card waits again.
 * Without the app server the buttons are disabled and say why.
 *
 * Plugged into the timeline through `TimelineSlotsContext` (see `slots.ts`) by `ThreadView`.
 */
import type { Approval } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, type IconName, Input } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js";
import type { Failure } from "../lib/projects/store.ts";
import {
  type ApprovalView,
  answersOf,
  approvalShortcut,
  approvalView,
  canRemember,
  emptyDraft,
  type QuestionDraft,
  rememberTarget,
  toggleOption,
} from "../lib/thread/approvals.ts";
import type { Decision } from "../lib/thread/store.ts";
import type { ApprovalSlotProps } from "./slots.ts";

export interface ApprovalCardProps extends ApprovalSlotProps {
  /** Sends the answer. Resolves `undefined` when the server took it, or the failure to show. */
  readonly onDecide: (approvalId: string, decision: Decision) => Promise<Failure | undefined>;
  /** No connection with the app server: the buttons wait for it. */
  readonly offline?: boolean | undefined;
}

const TITLE = {
  command: "thread.approval.title.command",
  "file-write": "thread.approval.title.file-write",
  tool: "thread.approval.title.tool",
  other: "thread.approval.title.generic",
  question: "thread.approval.title.question",
} as const satisfies Readonly<Record<Approval["kind"], TranslationKey>>;

const KIND = {
  command: "thread.approval.kind.command",
  "file-write": "thread.approval.kind.file-write",
  tool: "thread.approval.kind.tool",
  other: "thread.approval.kind.tool",
  question: "thread.approval.kind.question",
} as const satisfies Readonly<Record<Approval["kind"], TranslationKey>>;

const ICON: Readonly<Record<ApprovalView, IconName>> = {
  pending: "hand-stop",
  approved: "shield-check",
  denied: "ban",
  expired: "clock-x",
};

type Pressed = "approve" | "deny" | "remember";

export function ApprovalCard(props: ApprovalCardProps): JSX.Element {
  const i18n = useI18n();
  const titleId = `approval-${createUniqueId()}`;
  const [pressed, setPressed] = createSignal<Pressed | undefined>(undefined);
  const [failure, setFailure] = createSignal<Failure | undefined>(undefined);
  const [drafts, setDrafts] = createSignal<ReadonlyArray<QuestionDraft>>([]);

  const view = createMemo<ApprovalView | undefined>(() =>
    props.approval === undefined ? undefined : approvalView(props.approval, props.live),
  );
  const isQuestion = () => props.approval?.kind === "question";
  const questions = createMemo(() => props.approval?.questions ?? []);
  const answers = createMemo(() => answersOf(questions(), drafts()));
  const busy = () => pressed() !== undefined;
  const blocked = () => busy() || props.offline === true;

  const time = (iso: string | undefined) => (iso === undefined ? undefined : i18n.format.time(new Date(iso)));

  const decide = async (kind: Pressed) => {
    const approval = props.approval;
    if (approval === undefined || view() !== "pending" || blocked()) return;
    let decision: Decision;
    if (kind === "deny") decision = { decision: "deny" };
    else if (kind === "remember") decision = { decision: "approve", remember: true };
    else if (approval.kind === "question") {
      const picked = answers();
      if (picked === undefined) return;
      decision = { decision: "approve", answers: picked };
    } else decision = { decision: "approve" };
    setPressed(kind);
    setFailure(undefined);
    try {
      setFailure(await props.onDecide(approval.id, decision));
    } finally {
      setPressed(undefined);
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const action = approvalShortcut(event);
    if (action === undefined || view() !== "pending") return;
    // Ctrl+Backspace inside the free answer deletes a word, as everywhere.
    if (action === "deny" && event.target instanceof HTMLInputElement && event.target.type === "text") return;
    event.preventDefault();
    event.stopPropagation();
    void decide(action);
  };

  const setDraft = (index: number, next: (draft: QuestionDraft) => QuestionDraft) => {
    setDrafts((current) => {
      const copy = [...current];
      while (copy.length <= index) copy.push(emptyDraft());
      copy[index] = next(copy[index] ?? emptyDraft());
      return copy;
    });
  };

  const resolvedText = createMemo(() => {
    const approval = props.approval;
    switch (view()) {
      case "approved":
        return approval?.kind === "question"
          ? i18n.t("thread.approval.answered", { time: time(approval.decidedAt) ?? "" })
          : i18n.t("thread.approval.approvedAt", { time: time(approval?.decidedAt) ?? "" });
      case "denied":
        return approval?.kind === "question"
          ? i18n.t("thread.approval.skipped", { time: time(approval.decidedAt) ?? "" })
          : i18n.t("thread.approval.deniedAt", { time: time(approval?.decidedAt) ?? "" });
      case "expired":
        return i18n.t("thread.approval.expired");
      default:
        return undefined;
    }
  });

  const detail = createMemo(() => {
    const approval = props.approval;
    if (approval === undefined || approval.kind === "question") return undefined;
    const text = approval.detail.trim();
    return text === "" || text === approval.summary.trim() ? undefined : text;
  });

  return (
    <Show when={props.approval}>
      {(approval) => (
        <section
          class={["card", "approval", { resolved: view() !== "pending" }]}
          aria-labelledby={titleId}
          tabindex={-1}
          data-approval-id={approval().id}
          data-approval-state={view()}
          onKeyDown={onKeyDown}
        >
          <div class="card-head">
            <Icon name={ICON[view() ?? "pending"]} />
            <b id={titleId} class="approval-title">
              {i18n.t(TITLE[approval().kind])}
            </b>
            <span class="head-end">
              <span class="cap approval-kind">{i18n.t(KIND[approval().kind])}</span>
            </span>
          </div>
          <div class="card-body">
            <Show
              when={isQuestion()}
              fallback={
                <>
                  <div class="cmd">{approval().summary}</div>
                  <Show when={detail()}>
                    {(text) => (
                      <p class="cap approval-detail" title={text()}>
                        {text()}
                      </p>
                    )}
                  </Show>
                </>
              }
            >
              <For each={questions()} keyed={false}>
                {(question, index) => (
                  <QuestionField
                    question={question()}
                    draft={drafts()[index]}
                    answer={approval().answers?.[question().question]}
                    editable={view() === "pending"}
                    disabled={blocked()}
                    onToggle={(label) => setDraft(index, (draft) => toggleOption(draft, label, question().multiSelect))}
                    onOther={(text) =>
                      setDraft(index, (draft) => ({
                        selected: question().multiSelect ? draft.selected : [],
                        other: text,
                      }))
                    }
                  />
                )}
              </For>
            </Show>
            <Show when={view() === "pending" ? failure() : undefined}>
              {(problem) => (
                <div class="notice danger" role="alert">
                  <Icon name="alert-triangle" />
                  <span class="notice-text">
                    {i18n.t("thread.approval.failed", {
                      reason: i18n.t(problem().key as TranslationKey, problem().vars),
                    })}
                  </span>
                </div>
              )}
            </Show>
            <div class="card-actions">
              <Switch>
                <Match when={view() === "pending"}>
                  <Button
                    variant="primary"
                    shortcut={i18n.t("thread.approval.approveKeys")}
                    loading={pressed() === "approve"}
                    disabled={props.offline === true || (isQuestion() && answers() === undefined)}
                    aria-keyshortcuts="Control+Enter"
                    onClick={() => void decide("approve")}
                  >
                    {isQuestion() ? i18n.t("thread.approval.answer") : i18n.t("thread.approval.approve")}
                  </Button>
                  <Button
                    variant="secondary"
                    loading={pressed() === "deny"}
                    disabled={props.offline === true || (busy() && pressed() !== "deny")}
                    aria-keyshortcuts="Control+Backspace"
                    title={i18n.t("thread.approval.denyHint")}
                    onClick={() => void decide("deny")}
                  >
                    {isQuestion() ? i18n.t("thread.approval.skip") : i18n.t("thread.approval.deny")}
                  </Button>
                  <Show when={canRemember(approval())}>
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={pressed() === "remember"}
                      disabled={props.offline === true || (busy() && pressed() !== "remember")}
                      onClick={() => void decide("remember")}
                    >
                      <Show when={rememberTarget(approval())} fallback={i18n.t("thread.approval.remember")}>
                        {(command) => (
                          <>
                            {i18n.t("thread.approval.rememberBefore")}
                            <span class="mono">{command()}</span>
                            {i18n.t("thread.approval.rememberAfter")}
                          </>
                        )}
                      </Show>
                    </Button>
                  </Show>
                  <Show when={props.offline === true}>
                    <span class="cap">{i18n.t("thread.approval.offline")}</span>
                  </Show>
                </Match>
                <Match when={resolvedText()}>
                  {(text) => (
                    <span class="cap approval-result">
                      <Show when={view() === "approved"}>
                        <Icon name="check" class="ok" />
                      </Show>
                      {text()}
                    </span>
                  )}
                </Match>
              </Switch>
            </div>
          </div>
        </section>
      )}
    </Show>
  );
}

interface QuestionFieldProps {
  readonly question: NonNullable<Approval["questions"]>[number];
  readonly draft: QuestionDraft | undefined;
  /** The answer already sent (resolved card). */
  readonly answer: string | undefined;
  readonly editable: boolean;
  readonly disabled: boolean;
  readonly onToggle: (label: string) => void;
  readonly onOther: (text: string) => void;
}

/** One question: its options (radio or checkbox) and "Outra resposta". Answered: the answer. */
function QuestionField(props: QuestionFieldProps): JSX.Element {
  const i18n = useI18n();
  const name = `q-${createUniqueId()}`;
  const otherId = `${name}-other`;
  const picked = (label: string) => props.draft?.selected.includes(label) === true;
  return (
    <fieldset class="ap-q" disabled={!props.editable || props.disabled}>
      <legend class="ap-q-legend">
        <Show when={props.question.header !== ""}>
          <span class="chip">
            <span>{props.question.header}</span>
          </span>
        </Show>
        <span class="ap-q-text">{props.question.question}</span>
      </legend>
      <Show
        when={props.editable}
        fallback={
          <p class="ap-q-answer">
            <Show when={props.answer} fallback={<span class="cap">{i18n.t("thread.approval.noAnswer")}</span>}>
              {(answer) => answer()}
            </Show>
          </p>
        }
      >
        <div class="ap-opts">
          <For each={props.question.options} keyed={false}>
            {(option) => (
              <label class={["ap-opt", { selected: picked(option().label) }]}>
                <input
                  type={props.question.multiSelect ? "checkbox" : "radio"}
                  name={name}
                  value={option().label}
                  checked={picked(option().label)}
                  onChange={() => props.onToggle(option().label)}
                />
                <span class="ap-opt-text">
                  <span class="ap-opt-label">{option().label}</span>
                  <Show when={option().description !== ""}>
                    <span class="cap">{option().description}</span>
                  </Show>
                </span>
              </label>
            )}
          </For>
        </div>
        <Input
          id={otherId}
          class="ap-other"
          aria-label={i18n.t("thread.approval.otherLabel")}
          placeholder={i18n.t("thread.approval.otherPlaceholder")}
          value={props.draft?.other ?? ""}
          onInput={(event) => props.onOther(event.currentTarget.value)}
        />
      </Show>
    </fieldset>
  );
}
