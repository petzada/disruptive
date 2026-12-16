/**
 * One card of the Decisões screen (spec M3-07 [3.7.2], design/screens/04-aprovacoes.html), with a variant per
 * kind of the unified feed:
 *
 * - tool approval: the M2-07 card; the arguments are never editable (only an optional reason);
 * - key request: the M2-08 key card; the typed value goes to `POST /secrets` + resolve and is cleared;
 * - instruction proposal: before/after diff (`ProposalDiffCard`);
 * - routine proposal: the M3-05 proposal card;
 * - memory proposal and draft: accept/reject (approve/discard) with an optional edit.
 *
 * Items from external content carry a visible warning. Every text from the server is rendered as text.
 */
import type { Bot, BotApprovalCard, RoutineProposal } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, type IconName, Textarea } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js";
import type { BotsApi } from "../lib/bots/api.ts";
import type { BotApprovalDecisionResult } from "../lib/bots/approvals.ts";
import type { Card } from "../lib/bots/conversation.ts";
import {
  type DecideResult,
  type DecisionAction,
  type DecisionItem,
  type DecisionNotice,
  isDecisionPending,
} from "../lib/bots/decisions.ts";
import type { Vault } from "../lib/bots/vault.ts";
import { BotApprovalCardView } from "./BotApprovalCard.tsx";
import { ProposalDiffCard } from "./ProposalDiffCard.tsx";
import { RoutineProposalCard } from "./RoutineProposalCard.tsx";
import { KeyCard } from "./Vault.tsx";

export interface DecisionCardProps {
  readonly item: DecisionItem;
  readonly bot: Bot | undefined;
  readonly nowMs: number;
  readonly offline: boolean;
  readonly submitting: DecisionAction | undefined;
  readonly notice: DecisionNotice | undefined;
  readonly routine?: RoutineProposal | undefined;
  readonly routinesApi?: NonNullable<BotsApi["routines"]> | undefined;
  readonly vault?: Vault | undefined;
  readonly onDecide: (action: DecisionAction, edit?: string) => Promise<DecideResult>;
  /** A card that decides through its own route (key, routine) reports the new state. */
  readonly onSettled: (state: string) => void;
}

/** The feed item of a tool approval, as the M2-07 card reads it. */
export function toApprovalCard(item: Extract<DecisionItem, { kind: "approval" }>): BotApprovalCard {
  return {
    id: item.id,
    botId: item.botId,
    projectId: item.projectId,
    runId: item.runId ?? "",
    action: item.action,
    target: item.target,
    risk: item.risk === "low" || item.risk === "high" ? item.risk : "medium",
    ...(item.cost === undefined ? {} : { cost: item.cost }),
    expiresAt: item.expiresAt,
    state: item.state,
    version: item.version,
  };
}

const as = <K extends DecisionItem["kind"]>(item: DecisionItem, kind: K) =>
  item.kind === kind ? (item as Extract<DecisionItem, { kind: K }>) : undefined;

export function DecisionCard(props: DecisionCardProps): JSX.Element {
  const i18n = useI18n();
  const pending = createMemo(() => isDecisionPending(props.item, props.nowMs));
  const botName = () => props.bot?.name ?? i18n.t("decisions.unknownBot", { id: props.item.botId.slice(0, 8) });
  return (
    <div class="dc-card" data-decision-id={props.item.id} data-decision-kind={props.item.kind}>
      <Show when={props.item.external}>
        <div class="notice warn dc-external" role="note" data-external="true">
          <Icon name="world" />
          <span>{i18n.t("decisions.external")}</span>
        </div>
      </Show>
      <Switch>
        <Match when={as(props.item, "approval")}>
          {(item) => (
            <BotApprovalCardView
              card={toApprovalCard(item())}
              botName={props.bot?.name}
              nowMs={props.nowMs}
              offline={props.offline}
              submitting={props.submitting === "approve" || props.submitting === "deny" ? props.submitting : undefined}
              error={props.notice === "failed" ? "unavailable" : undefined}
              conflictReloaded={props.notice === "conflict" || props.notice === "gone"}
              onDecide={(decision, reason) =>
                props
                  .onDecide(decision, reason)
                  .then(
                    (result): BotApprovalDecisionResult =>
                      result.ok
                        ? { ok: true, card: toApprovalCard(item()) }
                        : { ok: false, error: { code: result.code } },
                  )
              }
            />
          )}
        </Match>
        <Match when={as(props.item, "key_request")}>
          {(item) => (
            <>
              <p class="cap dc-key-meta">
                {i18n.t("decisions.key.purpose")}: <span class="mono">{item().purpose}</span>
                <Show when={item().secretName}>
                  {(name) => (
                    <>
                      {" · "}
                      {i18n.t("decisions.key.name")}: <span class="mono">{name()}</span>
                    </>
                  )}
                </Show>
              </p>
              <Show
                when={props.bot}
                fallback={
                  <section class="card approval resolved">
                    <div class="card-head">
                      <Icon name="key" />
                      <b>{i18n.t("decisions.kind.key_request")}</b>
                    </div>
                    <div class="card-body">
                      <p class="cap">{i18n.t("decisions.key.unknownBot")}</p>
                    </div>
                  </section>
                }
              >
                {(bot) => (
                  <KeyCard
                    card={
                      {
                        type: "key-request.changed",
                        id: item().id,
                        ...(item().runId === undefined ? {} : { runId: item().runId }),
                        state: pending() ? "pending" : item().state,
                      } satisfies Card
                    }
                    bot={bot()}
                    projectId={item().projectId}
                    vault={props.vault}
                    offline={props.offline}
                    resolved={() => props.onSettled("resolved")}
                  />
                )}
              </Show>
            </>
          )}
        </Match>
        <Match when={as(props.item, "instruction_proposal")}>
          {(item) => (
            <ProposalDiffCard
              item={item()}
              botName={botName()}
              pending={pending()}
              offline={props.offline}
              submitting={props.submitting}
              notice={props.notice}
              onDecide={(action) => void props.onDecide(action)}
            />
          )}
        </Match>
        <Match when={as(props.item, "routine_proposal")}>
          {(item) => (
            <Show
              when={props.routine !== undefined && props.routinesApi !== undefined && pending()}
              fallback={
                <section class={["card", "approval", "proposal", { resolved: !pending() }]}>
                  <div class="card-head">
                    <Icon name="clock-hour-4" />
                    <b class="approval-title">{i18n.t("decisions.routine.title", { bot: botName() })}</b>
                    <span class="head-end">
                      <span class="cap">{i18n.t(`decisions.state.${item().state}` as TranslationKey)}</span>
                    </span>
                  </div>
                  <div class="card-body">
                    <dl class="kv dc-kv">
                      <dt>{i18n.t("decisions.routine.name")}</dt>
                      <dd>{item().name}</dd>
                      <dt>{i18n.t("decisions.routine.trigger")}</dt>
                      <dd class="mono">{item().triggerKind}</dd>
                      <dt>{i18n.t("decisions.routine.prompt")}</dt>
                      <dd class="dc-pre">{item().prompt}</dd>
                    </dl>
                    <Show when={pending()}>
                      <p class="cap" role="status">
                        {i18n.t("decisions.routine.loading")}
                      </p>
                    </Show>
                  </div>
                </section>
              }
            >
              <RoutineProposalCard
                proposal={props.routine as RoutineProposal}
                api={props.routinesApi as NonNullable<BotsApi["routines"]>}
                offline={props.offline}
                onDecided={(state) => props.onSettled(state)}
              />
            </Show>
          )}
        </Match>
        <Match when={as(props.item, "memory_proposal")}>
          {(item) => (
            <EditableCard
              icon="brain"
              title={i18n.t("decisions.memory.title", { bot: botName() })}
              state={item().state}
              pending={pending()}
              offline={props.offline}
              submitting={props.submitting}
              notice={props.notice}
              rows={[
                {
                  label: i18n.t("decisions.memory.scope"),
                  value: i18n.t(item().scope === "global" ? "decisions.memory.global" : "decisions.memory.project"),
                },
                ...(item().reason === "" ? [] : [{ label: i18n.t("decisions.memory.reason"), value: item().reason }]),
              ]}
              contentLabel={i18n.t("decisions.memory.content")}
              editLabel={i18n.t("decisions.memory.editLabel")}
              content={item().proposedContent}
              maxLength={8000}
              confirm="accept"
              dismiss="reject"
              onDecide={props.onDecide}
            />
          )}
        </Match>
        <Match when={as(props.item, "draft")}>
          {(item) => (
            <EditableCard
              icon="file-text"
              title={i18n.t("decisions.draft.title", { bot: botName() })}
              state={item().state}
              pending={pending()}
              offline={props.offline}
              submitting={props.submitting}
              notice={props.notice}
              rows={[
                {
                  label: i18n.t("decisions.draft.channel"),
                  value: i18n.t(`decisions.draft.channels.${item().channelKind}` as TranslationKey),
                },
                { label: i18n.t("decisions.draft.target"), value: item().target, mono: true },
                ...(item().subject === undefined
                  ? []
                  : [{ label: i18n.t("decisions.draft.subject"), value: item().subject ?? "" }]),
              ]}
              contentLabel={i18n.t("decisions.draft.body")}
              editLabel={i18n.t("decisions.draft.editLabel")}
              content={item().body}
              maxLength={16000}
              confirm="approve"
              dismiss="discard"
              onDecide={props.onDecide}
            />
          )}
        </Match>
      </Switch>
    </div>
  );
}

interface EditableCardProps {
  readonly icon: IconName;
  readonly title: string;
  readonly state: string;
  readonly pending: boolean;
  readonly offline: boolean;
  readonly submitting: DecisionAction | undefined;
  readonly notice: DecisionNotice | undefined;
  readonly rows: ReadonlyArray<{ readonly label: string; readonly value: string; readonly mono?: boolean }>;
  readonly contentLabel: string;
  readonly editLabel: string;
  readonly content: string;
  readonly maxLength: number;
  readonly confirm: "accept" | "approve";
  readonly dismiss: "reject" | "discard";
  readonly onDecide: (action: DecisionAction, edit?: string) => Promise<DecideResult>;
}

/** Memory proposal and draft: the content, an optional edit before confirming, and the two decisions. */
function EditableCard(props: EditableCardProps): JSX.Element {
  const i18n = useI18n();
  const titleId = `decision-${createUniqueId()}`;
  const [editing, setEditing] = createSignal(false);
  const [text, setText] = createSignal("");
  const busy = () => props.submitting !== undefined;
  const edited = () => editing() && text().trim() !== "" && text() !== props.content;
  const startEdit = () => {
    setText(props.content);
    setEditing(true);
  };
  const confirm = () => {
    if (editing() && text().trim() === "") return;
    void props.onDecide(props.confirm, edited() ? text() : undefined).then((result) => {
      if (result.ok) setEditing(false);
    });
  };
  return (
    <section
      class={["card", "approval", "proposal", { resolved: !props.pending }]}
      aria-labelledby={titleId}
      data-decision-state={props.state}
    >
      <div class="card-head">
        <Icon name={props.icon} />
        <b id={titleId} class="approval-title">
          {props.title}
        </b>
        <span class="head-end">
          <span class="cap">{i18n.t(`decisions.state.${props.state}` as TranslationKey)}</span>
        </span>
      </div>
      <div class="card-body">
        <dl class="kv dc-kv">
          <For each={props.rows} keyed={false}>
            {(row) => (
              <>
                <dt>{row().label}</dt>
                <dd class={{ mono: row().mono === true }}>{row().value}</dd>
              </>
            )}
          </For>
          <Show when={!editing()}>
            <dt>{props.contentLabel}</dt>
            <dd class="dc-pre">{props.content}</dd>
          </Show>
        </dl>
        <Show when={editing() && props.pending}>
          <Textarea
            label={props.editLabel}
            value={text()}
            maxlength={props.maxLength}
            showCount
            disabled={busy() || props.offline}
            onInput={(event) => setText(event.currentTarget.value)}
          />
        </Show>
        <Show when={props.notice}>
          {(notice) => (
            <div class={["notice", "dc-notice", { danger: notice() === "failed" }]} role="status">
              <Icon name="alert-circle" />
              <span>{i18n.t(`decisions.notice.${notice()}` as TranslationKey)}</span>
            </div>
          )}
        </Show>
        <div class="card-actions">
          <Switch>
            <Match when={props.pending}>
              <Button
                variant="primary"
                shortcut={i18n.t("decisions.actions.keys")}
                aria-keyshortcuts="Control+Enter"
                loading={props.submitting === props.confirm}
                disabled={props.offline || busy() || (editing() && text().trim() === "")}
                onClick={confirm}
              >
                {i18n.t(
                  edited()
                    ? props.confirm === "accept"
                      ? "decisions.actions.acceptEdited"
                      : "decisions.actions.approveEdited"
                    : `decisions.actions.${props.confirm}`,
                )}
              </Button>
              <Button
                variant="secondary"
                loading={props.submitting === props.dismiss}
                disabled={props.offline || busy()}
                onClick={() => void props.onDecide(props.dismiss)}
              >
                {i18n.t(`decisions.actions.${props.dismiss}`)}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                icon="pencil"
                disabled={busy() || props.offline}
                pressed={editing()}
                onClick={() => (editing() ? setEditing(false) : startEdit())}
              >
                {i18n.t(editing() ? "decisions.actions.cancelEdit" : "decisions.actions.edit")}
              </Button>
            </Match>
            <Match when={true}>
              <span class="cap approval-result">{i18n.t(`decisions.state.${props.state}` as TranslationKey)}</span>
            </Match>
          </Switch>
        </div>
      </div>
    </section>
  );
}
