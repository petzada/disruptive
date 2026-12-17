import {
  type AdeSuggestion,
  type Bot,
  type ConversationMessage,
  effectiveBotModel,
  MESSAGE_TEXT_MAX_LENGTH,
  type Message,
  type QueuedMessage,
} from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { BotFace, Button, Icon, type IconName, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Match, Show, Switch, useContext } from "solid-js";
import { useBotApprovals } from "../lib/bots/approvals.ts";
import { type Card, type Conversation, InboxContext, type Target } from "../lib/bots/conversation.ts";
import { type DecisionItem, isDecisionPending, useDecisions, useOpenDecisions } from "../lib/bots/decisions.ts";
import { buildTimeline, type TimelineItem } from "../lib/thread/timeline.ts";
import { AgentMessage, MarkerLine, UserMessage } from "../thread/Messages.tsx";
import { QueueList } from "../thread/QueueList.tsx";
import { type TimelineControls, TimelineFrame } from "../thread/Timeline.tsx";
import { AdeSuggestionCard } from "./AdeSuggestionCard.tsx";
import { BotApprovalCardView } from "./BotApprovalCard.tsx";
import { ClaudeLoginPanel } from "./ClaudeLogin.tsx";
import { DecidedLine, decidedMeta, useDecidedFocus } from "./DecidedLine.tsx";
import { RoutineProposalCard } from "./RoutineProposalCard.tsx";
import { KeyCard } from "./Vault.tsx";

export function DmPage(props: {
  bot: Bot;
  pwa?: boolean;
  projectId?: string | undefined;
  /** Text for the composer (⌘K "Pedir a <bot> sobre…"). Fills an empty draft once; never sends by itself. */
  draft?: string | undefined;
}): JSX.Element {
  const inbox = useContext(InboxContext);
  const [chat, setChat] = createSignal<Conversation>();
  createEffect(
    () => ({ id: props.bot.id, projectId: props.projectId }),
    ({ id, projectId }) => {
      setChat(inbox?.open(id, projectId));
      return () => inbox?.close();
    },
  );
  createEffect(
    () => ({ current: chat(), draft: props.draft }),
    ({ current, draft }) => {
      if (current === undefined || draft === undefined || draft.trim() === "") return;
      if (current.state.draft === "") current.edit(draft.slice(0, MESSAGE_TEXT_MAX_LENGTH));
    },
  );
  return (
    <Show when={chat()}>
      {(current) => <ConversationView pwa={props.pwa === true} bot={props.bot} chat={current()} />}
    </Show>
  );
}

// O histórico de mensagens traz apenas o texto de formatHandoffMessageText, sem handoffId.
function parseCase(message: ConversationMessage | undefined) {
  if (message?.role !== "owner" || message.untrusted || !message.text.startsWith("[Passar caso]\n")) return;
  const [body = "", ...excerpts] = message.text.split(/\n\n(?=--- [^\n]+ ---\n)/);
  const [header = "", ...parts] = body.split(/\n\n(?=(?:Objetivo|Feito|Falta|Notas|Arquivos):\n)/);
  if (!parts[0]?.startsWith("Objetivo:\n")) return;
  const fields = {
    Objetivo: "objective",
    Feito: "done",
    Falta: "remaining",
    Notas: "notes",
    Arquivos: "files",
  } as const;
  return {
    repo: header.match(/^Repositório: (.+)$/m)?.[1],
    branch: header.match(/^Branch: (.+)$/m)?.[1],
    sha: header.match(/^Commit: (.+)$/m)?.[1],
    sections: parts.map((part) => {
      const index = part.indexOf(":\n");
      return { name: fields[part.slice(0, index) as keyof typeof fields], value: part.slice(index + 2) };
    }),
    excerpts: excerpts.join("\n\n"),
  };
}
export function HandoffCard(props: { data: NonNullable<ReturnType<typeof parseCase>> }): JSX.Element {
  const { t } = useI18n();
  return (
    <article class="card" style={{ "overflow-wrap": "anywhere" }}>
      <div class="card-head">
        <Icon name="robot" />
        <strong>{t("thread.handoff.received")}</strong>
      </div>
      <div class="card-body" style={{ display: "grid", gap: "var(--space-2)" }}>
        <Show when={props.data.repo}>
          <code>{props.data.repo}</code>
        </Show>
        <Show when={props.data.branch}>
          <div>
            <Icon name="git-branch" />{" "}
            <code>
              {props.data.branch} {props.data.sha?.slice(0, 8)}
            </code>
          </div>
        </Show>
        <For each={props.data.sections}>
          {(section) => (
            <div>
              <strong>{t(`thread.handoff.${section.name}`)}</strong>
              <div style={{ "white-space": "pre-wrap" }}>{section.value}</div>
            </div>
          )}
        </For>
        <Show when={props.data.excerpts}>
          <details>
            <summary>{t("thread.handoff.excerpts")}</summary>
            <pre style={{ "white-space": "pre-wrap" }}>{props.data.excerpts}</pre>
          </details>
        </Show>
      </div>
    </article>
  );
}

function asMessage(m: ConversationMessage, tool: string): Message {
  return {
    id: m.id,
    threadId: m.conversationId,
    createdAt: m.createdAt,
    role: m.role === "owner" ? "user" : "assistant",
    ...(m.runId ? { turnId: m.runId } : {}),
    parts:
      m.role === "tool"
        ? [{ type: "toolCall", name: m.source || tool, callId: m.id, input: {}, output: m.text, status: "done" }]
        : [{ type: "text", text: m.text }],
  };
}

function cardStatus(state: string) {
  switch (state) {
    case "pending":
    case "approved":
    case "denied":
    case "expired":
    case "cancelled":
    case "accepted":
    case "rejected":
      return state;
    default:
      return "updated";
  }
}

function ConversationCard(props: { card: Card }): JSX.Element {
  const i18n = useI18n();
  return (
    <div class="card approval">
      <div class="card-head">
        <Icon name="hand-stop" />
        <b>{i18n.t(props.card.type === "approval.changed" ? "bots.dm.approval" : "bots.dm.proposal")}</b>
        <span class="cap">{i18n.t(`bots.dm.${cardStatus(props.card.state)}`)}</span>
      </div>
    </div>
  );
}

const DECIDED_ICON: Readonly<Record<string, IconName>> = {
  accepted: "circle-check",
  approved: "circle-check",
  rejected: "circle-x",
  discarded: "circle-x",
  denied: "ban",
  expired: "clock-x",
  cancelled: "circle-x",
  obsolete: "circle-x",
};

/** What the decided line says after the kind: the content itself, cut to one line by the CSS. */
function decidedSummary(item: DecisionItem, bot: string, t: ReturnType<typeof useI18n>["t"]): string {
  switch (item.kind) {
    case "memory_proposal":
      return item.proposedContent;
    case "draft":
      return `${item.target} · ${item.subject ?? item.body}`;
    case "instruction_proposal":
      return t("decisions.instruction.title", { bot });
    default:
      return "";
  }
}

/** The content behind the decided line, as Decisões shows it (texts from the server only as text). */
function DecidedContent(props: { item: DecisionItem }): JSX.Element {
  const i18n = useI18n();
  const as = <K extends DecisionItem["kind"]>(kind: K) =>
    props.item.kind === kind ? (props.item as Extract<DecisionItem, { kind: K }>) : undefined;
  return (
    <dl class="kv dc-kv">
      <Switch>
        <Match when={as("memory_proposal")}>
          {(item) => (
            <>
              <dt>{i18n.t("decisions.memory.scope")}</dt>
              <dd>{i18n.t(item().scope === "global" ? "decisions.memory.global" : "decisions.memory.project")}</dd>
              <Show when={item().reason !== ""}>
                <dt>{i18n.t("decisions.memory.reason")}</dt>
                <dd>{item().reason}</dd>
              </Show>
              <dt>{i18n.t("decisions.memory.content")}</dt>
              <dd class="dc-pre">{item().proposedContent}</dd>
            </>
          )}
        </Match>
        <Match when={as("draft")}>
          {(item) => (
            <>
              <dt>{i18n.t("decisions.draft.channel")}</dt>
              <dd>{i18n.t(`decisions.draft.channels.${item().channelKind}` as TranslationKey)}</dd>
              <dt>{i18n.t("decisions.draft.target")}</dt>
              <dd class="mono">{item().target}</dd>
              <Show when={item().subject}>
                {(subject) => (
                  <>
                    <dt>{i18n.t("decisions.draft.subject")}</dt>
                    <dd>{subject()}</dd>
                  </>
                )}
              </Show>
              <dt>{i18n.t("decisions.draft.body")}</dt>
              <dd class="dc-pre">{item().body}</dd>
            </>
          )}
        </Match>
        <Match when={as("instruction_proposal")}>
          {(item) => (
            <>
              <dt>{i18n.t("decisions.dm.instructionAfter")}</dt>
              <dd class="dc-pre">{item().after}</dd>
            </>
          )}
        </Match>
      </Switch>
    </dl>
  );
}

/**
 * Card of an instruction or memory proposal, or of a draft, in the DM (spec M3-07 §5): the decision itself lives
 * in Decisões, so the DM only points there and reads the state from the same store (no duplicated state). Once
 * decided, here or by `decision.changed`, it shrinks to one line with no action (#359).
 */
function DecisionLinkCard(props: {
  item: DecisionItem;
  bot: string;
  nowMs: number;
  open: (() => void) | undefined;
}): JSX.Element {
  const i18n = useI18n();
  const pending = createMemo(() => isDecisionPending(props.item, props.nowMs));
  const focusRef = useDecidedFocus(pending);
  const icon = (): IconName =>
    props.item.kind === "memory_proposal" ? "brain" : props.item.kind === "draft" ? "file-text" : "file-diff";
  const stateLabel = () => i18n.t(`decisions.state.${props.item.state}` as TranslationKey);
  return (
    <div
      ref={focusRef}
      tabindex={-1}
      class={[
        "card",
        "approval",
        "proposal",
        "dc-dm",
        {
          resolved: !pending(),
          done: props.item.state === "accepted" || props.item.state === "approved",
        },
      ]}
      data-decision-id={props.item.id}
      data-decision-state={pending() ? "pending" : props.item.state}
    >
      <Show
        when={pending()}
        fallback={
          <DecidedLine
            icon={DECIDED_ICON[props.item.state] ?? "circle-check"}
            kind={i18n.t(`decisions.kind.${props.item.kind}` as TranslationKey)}
            summary={decidedSummary(props.item, props.bot, i18n.t)}
            meta={decidedMeta(i18n, stateLabel(), props.item.decidedAt)}
          >
            <DecidedContent item={props.item} />
          </DecidedLine>
        }
      >
        <div class="card-head">
          <Icon name={icon()} />
          <b>{i18n.t(`decisions.kind.${props.item.kind}` as TranslationKey)}</b>
          <span class="head-end">
            <span class="cap">{stateLabel()}</span>
          </span>
        </div>
        <div class="card-body">
          <p class="cap">{i18n.t("decisions.dm.waiting")}</p>
          <Show when={props.open}>
            {(open) => (
              <div class="card-actions">
                <Button size="sm" variant="secondary" icon="external-link" onClick={() => open()()}>
                  {i18n.t("decisions.dm.open")}
                </Button>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}

export function ConversationView(props: { bot: Bot; pwa?: boolean; chat: Conversation }): JSX.Element {
  const i18n = useI18n();
  const approvals = useBotApprovals();
  const decisions = useDecisions();
  const openDecisions = useOpenDecisions();
  const state = () => props.chat.state;
  // Instruction and memory proposals and drafts of this DM, from the Decisões store.
  const dmDecisions = createMemo(() =>
    (decisions?.state.items ?? []).filter(
      (item) =>
        (item.kind === "instruction_proposal" || item.kind === "memory_proposal" || item.kind === "draft") &&
        item.botId === props.bot.id &&
        item.projectId === state().projectId &&
        (props.chat.conversationId() === undefined || item.conversationId === props.chat.conversationId()),
    ),
  );
  const knownDecision = (card: Card) => card.type === "proposal.changed" && decisions?.byId(card.id) !== undefined;
  const inbox = useContext(InboxContext);
  const offline = () => !props.chat.online();
  const messages = createMemo(() => new Map(state().messages.map((m) => [m.id, m])));
  const runs = createMemo(() => new Map(state().runs.map((r) => [r.id, r])));
  const requests = createMemo(
    () =>
      new Map(
        state()
          .messages.filter((m) => m.role === "owner")
          .map((m) => [m.runId, m]),
      ),
  );
  const ownerRunIds = createMemo(
    () =>
      new Set(
        state()
          .messages.filter((m) => m.role === "owner" && m.runId)
          .map((m) => m.runId as string),
      ),
  );
  const botApprovals = createMemo(() => approvals?.forBot(props.bot.id) ?? []);
  const standaloneApprovals = createMemo(() => botApprovals().filter((card) => !ownerRunIds().has(card.runId)));
  const active = createMemo(() => state().runs.filter((r) => r.state === "running" || r.state === "waiting"));
  const queue = createMemo((): QueuedMessage[] =>
    state().messages.flatMap((m) => {
      if (m.role !== "owner" || !m.runId || runs().get(m.runId)?.state !== "queued") return [];
      return [{ ...asMessage(m, ""), id: m.runId }];
    }),
  );
  const rows = createMemo(() =>
    state().messages.flatMap((m) => {
      const run = m.runId ? runs().get(m.runId) : undefined;
      const live = run?.state === "running" || run?.state === "waiting";
      return buildTimeline([asMessage(m, i18n.t("bots.dm.tool"))], live ? run.id : undefined);
    }),
  );
  const suggestions = createMemo(() => {
    const grouped = new Map<string, AdeSuggestion[]>();
    const keys = new Set(rows().map((row) => row.key));
    for (const card of state().suggestions) {
      const key = card.messageId && keys.has(card.messageId) ? card.messageId : "";
      const group = grouped.get(key) ?? [];
      group.push(card);
      grouped.set(key, group);
    }
    return grouped;
  });
  const standaloneCards = createMemo(() =>
    state().cards.filter(
      (card) =>
        card.runId === undefined &&
        !knownDecision(card) &&
        (card.type !== "approval.changed" || approvals?.byId(card.id) === undefined),
    ),
  );
  const count = () =>
    rows().length +
    dmDecisions().length +
    state().proposals.length +
    state().suggestions.length +
    standaloneCards().length +
    standaloneApprovals().length;
  let input: HTMLTextAreaElement | undefined;
  let controls: TimelineControls | undefined;
  const direct = (target?: Target) => {
    props.chat.direct(target);
    input?.focus();
  };
  const submit = async () => {
    if (await props.chat.send()) controls?.jumpToEnd();
  };
  const prompt = () => i18n.t("bots.dm.prompt", { name: props.bot.name });
  const excerpt = (text: string) => text.slice(0, 90);
  const runLabel = (id: string) => excerpt(requests().get(id)?.text ?? id);
  return (
    <>
      <Switch>
        <Match when={state().status === "loading" && !offline() && count() === 0}>
          <div class="bot-empty-page" role="status">
            <Spinner label={i18n.t("bots.dm.loading")} />
            {i18n.t("bots.dm.loading")}
          </div>
        </Match>
        <Match when={count() === 0}>
          <div class="bot-empty-page">
            <BotFace color={props.bot.face.color} accessory={props.bot.face.accessory} size="xl" decorative />
            <h1>{i18n.t("bots.dm.empty", { name: props.bot.name })}</h1>
            <p class="muted small">{props.bot.description}</p>
          </div>
        </Match>
        <Match when={true}>
          <TimelineFrame
            announcement={state().runs.some((r) => r.state === "waiting") ? i18n.t("bots.dm.waiting") : undefined}
            count={count()}
            controls={(value) => {
              controls = value;
            }}
          >
            <ol class="timeline-list" aria-busy={active().some((r) => r.state === "running") ? "true" : "false"}>
              <For each={rows()} keyed={(item) => item.key}>
                {(item) => {
                  const message = () => messages().get(item().key);
                  const handoff = createMemo(() => parseCase(message()));
                  const run = () => runs().get(message()?.runId ?? "");
                  const parent = () => messages().get(message()?.parentId ?? "");
                  const waiting = () => run()?.state === "waiting" && message()?.role === "bot";
                  const reply = () => {
                    const m = message();
                    if (!m) return;
                    direct({
                      label: excerpt(m.text),
                      parentId: m.parentId ?? m.id,
                      ...(waiting() && m.runId ? { replyToRunId: m.runId } : {}),
                    });
                  };
                  return (
                    <li class="tl-row">
                      <Show when={parent()}>
                        {(source) => (
                          <div class="cap dm-quote">{i18n.t("bots.dm.target", { text: excerpt(source().text) })}</div>
                        )}
                      </Show>
                      <Show when={message()?.untrusted}>
                        <div class="notice warn">
                          {i18n.t("bots.dm.external")} {message()?.source}
                        </div>
                      </Show>
                      <Switch>
                        <Match when={handoff()}>{(data) => <HandoffCard data={data()} />}</Match>
                        <Match
                          when={
                            item().kind === "user" ? (item() as Extract<TimelineItem, { kind: "user" }>) : undefined
                          }
                        >
                          {(user) => <UserMessage item={user()} />}
                        </Match>
                        <Match
                          when={
                            item().kind === "agent" ? (item() as Extract<TimelineItem, { kind: "agent" }>) : undefined
                          }
                        >
                          {(agent) => (
                            <AgentMessage
                              item={agent()}
                              author={props.bot.name}
                              avatar={
                                <BotFace
                                  color={props.bot.face.color}
                                  accessory={props.bot.face.accessory}
                                  state={waiting() ? "wait" : agent().live ? "working" : "free"}
                                  size="lg"
                                  decorative
                                />
                              }
                              model={effectiveBotModel(props.bot.brain).model}
                              waiting={waiting()}
                              approvals={{}}
                              cwd={undefined}
                            />
                          )}
                        </Match>
                      </Switch>
                      <div class={["dm-line", { "notice warn": waiting() }]}>
                        <Show when={waiting()}>
                          <Icon name="hand-stop" />
                          <b>{i18n.t("bots.dm.waiting")}</b>
                        </Show>
                        <Button
                          size="sm"
                          variant={waiting() ? "secondary" : "ghost"}
                          disabled={state().sending}
                          onClick={reply}
                        >
                          {i18n.t("bots.dm.reply")}
                        </Button>
                      </div>
                      <Show when={message()?.role === "owner"}>
                        <Show when={run()?.state === "interrupted"}>
                          <MarkerLine marker="interrupted" at={message()?.createdAt ?? ""} />
                        </Show>
                        <Show when={run()?.state === "failed"}>
                          <Show
                            when={run()?.failure === "login_required"}
                            fallback={<div class="notice danger">{i18n.t("bots.dm.failed")}</div>}
                          >
                            <ClaudeLoginPanel
                              variant="required"
                              botId={props.bot.id}
                              botName={props.bot.name}
                              api={inbox?.api.claudeLogin}
                              offline={offline()}
                            />
                          </Show>
                        </Show>
                        <For
                          each={botApprovals().filter((card) => card.runId === message()?.runId)}
                          keyed={(card) => card.id}
                        >
                          {(card) => (
                            <BotApprovalCardView
                              card={card()}
                              botName={props.bot.name}
                              nowMs={approvals?.state.nowMs ?? Date.now()}
                              offline={offline()}
                              submitting={approvals?.state.submitting[card().id]}
                              error={approvals?.state.cardErrors[card().id]}
                              conflictReloaded={approvals?.state.conflictReloaded[card().id]}
                              compact
                              onDecide={(decision, reason) =>
                                approvals === undefined
                                  ? Promise.resolve({ ok: false, error: { code: "unavailable" } })
                                  : approvals.decide(card().id, decision, reason)
                              }
                            />
                          )}
                        </For>
                        <For
                          each={state().cards.filter(
                            (c) =>
                              c.runId !== undefined &&
                              c.runId === message()?.runId &&
                              !knownDecision(c) &&
                              (c.type !== "approval.changed" || approvals?.byId(c.id) === undefined),
                          )}
                        >
                          {(card) => (
                            <Show
                              when={card.type === "key-request.changed"}
                              fallback={<ConversationCard card={card} />}
                            >
                              <KeyCard
                                card={card}
                                vault={inbox?.vault}
                                bot={props.bot}
                                projectId={state().projectId}
                                offline={offline()}
                                resolved={() => props.chat.resolveKey(card.id)}
                              />
                            </Show>
                          )}
                        </For>
                      </Show>
                      <For each={suggestions().get(item().key)} keyed={(card) => card.id}>
                        {(card) => <AdeSuggestionCard card={card()} pwa={props.pwa === true} />}
                      </For>
                    </li>
                  );
                }}
              </For>
              <For each={suggestions().get("")} keyed={(card) => card.id}>
                {(card) => (
                  <li class="tl-row">
                    <AdeSuggestionCard card={card()} pwa={props.pwa === true} />
                  </li>
                )}
              </For>
              <For each={standaloneApprovals()} keyed={(card) => card.id}>
                {(card) => (
                  <li class="tl-row">
                    <BotApprovalCardView
                      card={card()}
                      botName={props.bot.name}
                      nowMs={approvals?.state.nowMs ?? Date.now()}
                      offline={offline()}
                      submitting={approvals?.state.submitting[card().id]}
                      error={approvals?.state.cardErrors[card().id]}
                      conflictReloaded={approvals?.state.conflictReloaded[card().id]}
                      compact
                      onDecide={(decision, reason) =>
                        approvals === undefined
                          ? Promise.resolve({ ok: false, error: { code: "unavailable" } })
                          : approvals.decide(card().id, decision, reason)
                      }
                    />
                  </li>
                )}
              </For>
              <Show when={inbox?.api.routines}>
                {(api) => (
                  <For each={state().proposals} keyed={(p) => p.id}>
                    {(p) => (
                      <li class="tl-row">
                        <RoutineProposalCard
                          proposal={p()}
                          api={api()}
                          offline={offline()}
                          state={decisions?.byId(p().id)?.state}
                          compact
                        />
                      </li>
                    )}
                  </For>
                )}
              </Show>
              <For each={dmDecisions()} keyed={(item) => item.id}>
                {(item) => (
                  <li class="tl-row">
                    <DecisionLinkCard
                      item={item()}
                      bot={props.bot.name}
                      nowMs={decisions?.state.nowMs ?? Date.now()}
                      open={openDecisions}
                    />
                  </li>
                )}
              </For>
              <For each={standaloneCards()}>
                {(card) => (
                  <li class="tl-row">
                    <ConversationCard card={card} />
                  </li>
                )}
              </For>
            </ol>
          </TimelineFrame>
        </Match>
      </Switch>
      <div class="composer-wrap">
        <div class="inner">
          <Show when={offline()}>
            <div role="status" class="notice warn">
              <Icon name="alert-triangle" />
              {i18n.t("bots.dm.offline")}
            </div>
          </Show>
          <Show when={state().status === "error" && !offline()}>
            <div role="alert" class="notice danger">
              {i18n.t("bots.dm.loadError")}
              <Button size="sm" variant="secondary" onClick={() => void props.chat.reload()}>
                {i18n.t("thread.error.retry")}
              </Button>
            </div>
          </Show>
          <Show when={state().error}>
            {(error) => (
              <div role="alert" class="notice danger">
                {i18n.t(`bots.dm.${error()}`)}
              </div>
            )}
          </Show>
          <Show when={active().length > 0}>
            <div class="dm-work">
              <span class="cap" role="status">
                {i18n.t(
                  active().length > 1
                    ? "bots.dm.parallel"
                    : active()[0]?.state === "waiting"
                      ? "bots.dm.waiting"
                      : "bots.dm.working",
                )}
              </span>
              <For each={active()} keyed={(run) => run.id}>
                {(run) => (
                  <div class="dm-line">
                    <span class="ellipsis">{runLabel(run().id)}</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      icon="player-stop"
                      disabled={offline()}
                      aria-label={i18n.t("bots.dm.stop", { text: runLabel(run().id) })}
                      onClick={() => void props.chat.stop(run().id)}
                    >
                      {i18n.t("thread.composer.stop")}
                    </Button>
                  </div>
                )}
              </For>
            </div>
          </Show>
          <QueueList
            queue={queue()}
            paused={undefined}
            disabled={offline()}
            actions={{
              remove: (id) => props.chat.stop(id),
            }}
          />
          <div class="composer">
            <Show when={state().target}>
              {(target) => (
                <div class="dm-line">
                  <span class="cap ellipsis">{i18n.t("bots.dm.target", { text: target().label })}</span>
                  <Button size="sm" variant="ghost" disabled={state().sending} onClick={() => direct()}>
                    {i18n.t("bots.dm.cancel")}
                  </Button>
                </div>
              )}
            </Show>
            <textarea
              ref={(el) => {
                input = el;
              }}
              class="composer-input"
              aria-label={prompt()}
              placeholder={prompt()}
              maxlength={MESSAGE_TEXT_MAX_LENGTH}
              rows={2}
              value={state().draft}
              readonly={state().sending}
              onInput={(event) => props.chat.edit(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.isComposing) return;
                if (event.key === "Escape" && state().target) {
                  event.preventDefault();
                  event.stopPropagation();
                  direct();
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  if (!event.repeat) void submit();
                }
              }}
            />
            <div class="bar">
              <span class="bar-spacer" />
              <Button
                icon="arrow-up"
                loading={state().sending}
                disabled={offline() || state().status !== "ready" || !state().draft.trim() || state().sending}
                onClick={() => void submit()}
              >
                {i18n.t("thread.composer.send")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
