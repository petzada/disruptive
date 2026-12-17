/**
 * Interactive tool-approval card for bot DMs and the Approvals screen (spec M2-07, issue #176,
 * design/screens/04-aprovacoes.html, design/guide-cartao.html).
 *
 * Displays action, target, risk, known cost, origin and scope without any secret values or raw
 * tool arguments. Supports approve/deny with optional reason, disables actions while submitting or
 * offline, prevents duplicate submissions, reloads on 409 conflict, shows no actions once resolved
 * or expired, and preserves keyboard focus on the card after resolution.
 */
import {
  APPROVAL_REASON_MAX_LENGTH,
  type BotApprovalCard,
  type BotApprovalDecisionKind,
  type BotApprovalRisk,
  type BotApprovalState,
} from "@disruptive/contracts";
import type { BotsErrorCode } from "@disruptive/desktop";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, type IconName, Input } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, createUniqueId, Match, Show, Switch } from "solid-js";
import { type BotApprovalDecisionResult, effectiveApprovalState } from "../lib/bots/approvals.ts";
import { DecidedLine } from "./DecidedLine.tsx";

export interface BotApprovalCardProps {
  readonly card: BotApprovalCard;
  readonly botName?: string | undefined;
  readonly scopeLabel?: string | undefined;
  readonly nowMs: number;
  readonly offline: boolean;
  readonly submitting?: BotApprovalDecisionKind | undefined;
  readonly error?: BotsErrorCode | undefined;
  readonly conflictReloaded?: boolean | undefined;
  readonly primary?: boolean | undefined;
  readonly focused?: boolean | undefined;
  /** In the DM, a decided card shrinks to one line with no action (#359). */
  readonly compact?: boolean | undefined;
  readonly onDecide: (decision: BotApprovalDecisionKind, reason?: string) => Promise<BotApprovalDecisionResult>;
  readonly onFocusCard?: (() => void) | undefined;
  readonly ref?: ((el: HTMLElement) => void) | undefined;
}

const STATE_ICON: Readonly<Record<BotApprovalState, IconName>> = {
  pending: "hand-stop",
  approved: "shield-check",
  denied: "ban",
  expired: "clock-x",
  cancelled: "circle-x",
};

const RISK_KEY: Readonly<Record<BotApprovalRisk, TranslationKey>> = {
  low: "bots.approvals.card.riskLevel.low",
  medium: "bots.approvals.card.riskLevel.medium",
  high: "bots.approvals.card.riskLevel.high",
};

const STATE_KEY: Readonly<Record<BotApprovalState, TranslationKey>> = {
  pending: "bots.approvals.card.state.pending",
  approved: "bots.approvals.card.state.approved",
  denied: "bots.approvals.card.state.denied",
  expired: "bots.approvals.card.state.expired",
  cancelled: "bots.approvals.card.state.cancelled",
};

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function BotApprovalCardView(props: BotApprovalCardProps): JSX.Element {
  const i18n = useI18n();
  const titleId = `bot-approval-${createUniqueId()}`;
  const reasonId = `${titleId}-reason`;
  const [reason, setReason] = createSignal("");
  let sectionEl: HTMLElement | undefined;
  let hadFocus = false;

  const state = createMemo<BotApprovalState>(() => effectiveApprovalState(props.card, props.nowMs));
  const pending = () => state() === "pending";
  const busy = () => props.submitting !== undefined;
  const blocked = () => busy() || props.offline || !pending();

  // Preserve keyboard focus on the card container when actions disappear after resolution/expiration.
  createEffect(
    () => pending(),
    (isPending, wasPending) => {
      if (wasPending === true && !isPending && sectionEl !== undefined) {
        const active = document.activeElement;
        if (hadFocus || active === null || active === document.body || sectionEl.contains(active)) {
          queueMicrotask(() => sectionEl?.focus());
        }
        hadFocus = false;
      }
    },
  );

  const decide = async (kind: BotApprovalDecisionKind) => {
    if (blocked()) return;
    hadFocus =
      sectionEl !== undefined && (sectionEl.contains(document.activeElement) || document.activeElement === sectionEl);
    await props.onDecide(kind, reason());
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!pending() || event.defaultPrevented || event.altKey || event.shiftKey) return;
    const mod = event.ctrlKey || event.metaKey;
    if (!mod) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void decide("approve");
      return;
    }
    if (event.key === "Backspace") {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void decide("deny");
    }
  };

  const originText = createMemo(() => {
    const bot = props.botName ?? shortId(props.card.botId);
    return i18n.t("bots.approvals.card.originRun", { bot, run: shortId(props.card.runId) });
  });

  const scopeText = createMemo(() => props.scopeLabel ?? shortId(props.card.projectId));

  const expiresText = createMemo(() => {
    const ms = Date.parse(props.card.expiresAt);
    if (Number.isNaN(ms)) return props.card.expiresAt;
    return i18n.t("bots.approvals.card.expiresAt", { time: i18n.format.time(new Date(ms)) });
  });

  return (
    <section
      ref={(el) => {
        sectionEl = el;
        props.ref?.(el);
      }}
      class={[
        "card",
        "approval",
        "bot-approval",
        {
          resolved: !pending(),
          done: props.compact === true && state() === "approved",
          "is-focus": props.focused === true,
        },
      ]}
      aria-labelledby={titleId}
      tabindex={-1}
      data-bot-approval-id={props.card.id}
      data-approval-state={state()}
      data-approval-risk={props.card.risk}
      onFocusIn={() => props.onFocusCard?.()}
      onKeyDown={onKeyDown}
    >
      <Show
        when={props.compact === true && !pending()}
        fallback={
          <>
            <div class="card-head">
              <Icon name={STATE_ICON[state()]} />
              <b id={titleId} class="approval-title">
                <Show when={props.botName} fallback={i18n.t("bots.approvals.card.titleGeneric")}>
                  {(name) => i18n.t("bots.approvals.card.title", { bot: name() })}
                </Show>
              </b>
              <span class="head-end">
                <span class={["bot-approval-risk", `risk-${props.card.risk}`]}>
                  {i18n.t(RISK_KEY[props.card.risk])}
                </span>
              </span>
            </div>

            <div class="card-body">
              <dl class="kv bot-approval-kv">
                <dt>{i18n.t("bots.approvals.card.action")}</dt>
                <dd class="mono">{props.card.action}</dd>

                <dt>{i18n.t("bots.approvals.card.target")}</dt>
                <dd class="mono bot-approval-target">{props.card.target}</dd>

                <dt>{i18n.t("bots.approvals.card.risk")}</dt>
                <dd>{i18n.t(RISK_KEY[props.card.risk])}</dd>

                <Show when={props.card.cost !== undefined}>
                  <dt>{i18n.t("bots.approvals.card.cost")}</dt>
                  <dd class="mono">{props.card.cost}</dd>
                </Show>

                <dt>{i18n.t("bots.approvals.card.origin")}</dt>
                <dd>{originText()}</dd>

                <dt>{i18n.t("bots.approvals.card.scope")}</dt>
                <dd>{scopeText()}</dd>

                <Show when={pending()}>
                  <dt>{i18n.t("bots.approvals.card.expires")}</dt>
                  <dd>{expiresText()}</dd>
                </Show>
              </dl>

              <Show when={pending()}>
                <div class="bot-approval-reason">
                  <label for={reasonId} class="cap">
                    {i18n.t("bots.approvals.card.reasonLabel")}
                  </label>
                  <Input
                    id={reasonId}
                    value={reason()}
                    maxlength={APPROVAL_REASON_MAX_LENGTH}
                    placeholder={i18n.t("bots.approvals.card.reasonPlaceholder")}
                    disabled={busy() || props.offline}
                    onInput={(event) => setReason(event.currentTarget.value)}
                  />
                </div>
              </Show>

              <Show when={pending() && props.error !== undefined}>
                <div class="notice danger bot-approval-notice" role="alert">
                  <Icon name="alert-triangle" />
                  <span>{i18n.t("bots.approvals.card.sendFailed")}</span>
                </div>
              </Show>

              <Show when={props.conflictReloaded === true}>
                <div class="notice bot-approval-notice" role="status">
                  <Icon name="alert-circle" />
                  <span>{i18n.t("bots.approvals.card.conflictReloaded")}</span>
                </div>
              </Show>

              <div class="card-actions">
                <Switch>
                  <Match when={pending()}>
                    <Button
                      variant={props.primary === false ? "secondary" : "primary"}
                      {...(props.primary === false ? {} : { shortcut: i18n.t("bots.approvals.card.approveKeys") })}
                      loading={props.submitting === "approve"}
                      disabled={props.offline || busy()}
                      aria-keyshortcuts="Control+Enter"
                      onClick={() => void decide("approve")}
                    >
                      {i18n.t("bots.approvals.card.approve")}
                    </Button>
                    <Button
                      variant={props.primary === false ? "ghost" : "secondary"}
                      loading={props.submitting === "deny"}
                      disabled={props.offline || busy()}
                      aria-keyshortcuts="Control+Backspace"
                      title={i18n.t("bots.approvals.card.denyHint")}
                      onClick={() => void decide("deny")}
                    >
                      {i18n.t("bots.approvals.card.deny")}
                    </Button>
                    <Show when={props.offline}>
                      <span class="cap" role="status">
                        {i18n.t("bots.approvals.card.offline")}
                      </span>
                    </Show>
                  </Match>
                  <Match when={true}>
                    <span class="cap approval-result" role="status">
                      <Show when={state() === "approved"}>
                        <Icon name="check" class="ok" />
                      </Show>
                      {i18n.t(STATE_KEY[state()])}
                    </span>
                  </Match>
                </Switch>
              </div>
            </div>
          </>
        }
      >
        <DecidedLine
          icon={STATE_ICON[state()]}
          kind={i18n.t("decisions.kind.approval")}
          labelId={titleId}
          summary={`${props.card.action} · ${props.card.target}`}
          meta={i18n.t(STATE_KEY[state()])}
        >
          <dl class="kv bot-approval-kv">
            <dt>{i18n.t("bots.approvals.card.action")}</dt>
            <dd class="mono">{props.card.action}</dd>
            <dt>{i18n.t("bots.approvals.card.target")}</dt>
            <dd class="mono bot-approval-target">{props.card.target}</dd>
            <dt>{i18n.t("bots.approvals.card.risk")}</dt>
            <dd>{i18n.t(RISK_KEY[props.card.risk])}</dd>
            <Show when={props.card.cost !== undefined}>
              <dt>{i18n.t("bots.approvals.card.cost")}</dt>
              <dd class="mono">{props.card.cost}</dd>
            </Show>
            <dt>{i18n.t("bots.approvals.card.origin")}</dt>
            <dd>{originText()}</dd>
          </dl>
        </DecidedLine>
        <Show when={props.conflictReloaded === true}>
          <div class="card-body">
            <div class="notice bot-approval-notice" role="status">
              <Icon name="alert-circle" />
              <span>{i18n.t("bots.approvals.card.conflictReloaded")}</span>
            </div>
          </div>
        </Show>
      </Show>
    </section>
  );
}
