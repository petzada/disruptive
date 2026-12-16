/**
 * The rows of the timeline (design/guide-mensagem.html): your message in a bubble on the right; the
 * agent's message without a bubble, with who it is on top (avatar, name, model and time) and its
 * blocks (Markdown, thinking folded, tool steps, approval card); the system lines (stopped by you,
 * other markers) and the error card of a turn.
 */
import type { Approval } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Avatar, Button, Icon, type IconName, Lightbox, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch, useContext } from "solid-js";

import { InboxContext } from "../lib/bots/conversation.ts";
import { modelLabel, totalTokens } from "../lib/thread/format.ts";
import type { Block, Compaction, ErrorPart, MarkerKind, MarkerPart, TimelineItem } from "../lib/thread/timeline.ts";
import { AttachmentThumb } from "./AttachmentThumb.tsx";
import { Markdown } from "./Markdown.tsx";
import { type ApprovalSlotProps, useTimelineSlots } from "./slots.ts";
import { ToolRun, useDuration } from "./ToolRun.tsx";

type UserItem = Extract<TimelineItem, { kind: "user" }>;
type AgentItem = Extract<TimelineItem, { kind: "agent" }>;

/** A pasted message of 20 thousand characters comes folded. */
const LONG_MESSAGE_CHARS = 1500;
const LONG_MESSAGE_LINES = 12;

export function UserMessage(props: { readonly item: UserItem }): JSX.Element {
  const i18n = useI18n();
  const long = createMemo(
    () => props.item.text.length > LONG_MESSAGE_CHARS || props.item.text.split("\n").length > LONG_MESSAGE_LINES,
  );
  const [expanded, setExpanded] = createSignal(false);
  return (
    <div class="msg msg-user">
      <Show when={props.item.text !== ""}>
        <div class={["bubble", { clamped: long() && !expanded() }]}>{props.item.text}</div>
      </Show>
      <Show when={long()}>
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={expanded() ? "true" : "false"}
          onClick={() => setExpanded(!expanded())}
        >
          {expanded() ? i18n.t("thread.user.showLess") : i18n.t("thread.user.showAll")}
        </Button>
      </Show>
      <Show when={props.item.blocks.length > 0}>
        <div class="atts">
          <For each={props.item.blocks} keyed={(block) => block.key}>
            {(block) => (
              <Switch>
                <Match when={block().kind === "fileRef" ? (block() as Extract<Block, { kind: "fileRef" }>) : undefined}>
                  {(file) => (
                    <span class="chip" title={i18n.t("thread.user.file", { path: file().path })}>
                      <Icon name="file-text" />
                      <span class="mono">{file().path}</span>
                    </span>
                  )}
                </Match>
                <Match when={block().kind === "image" ? (block() as Extract<Block, { kind: "image" }>) : undefined}>
                  {(image) => <AttachedImage attachmentId={image().attachmentId} />}
                </Match>
              </Switch>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

/** An image of your message: a thumbnail that opens the enlarged view (Esc, outside or X close it). */
function AttachedImage(props: { readonly attachmentId: string }): JSX.Element {
  const i18n = useI18n();
  const slots = useTimelineSlots();
  const [open, setOpen] = createSignal(false);
  const [url, setUrl] = createSignal<string | undefined>(undefined);
  const [failed, setFailed] = createSignal(false);
  return (
    <>
      <button
        type="button"
        class="att-img"
        aria-haspopup="dialog"
        aria-label={i18n.t("thread.user.openImage")}
        data-attachment={props.attachmentId}
        onClick={() => setOpen(true)}
      >
        <AttachmentThumb
          class="thumb"
          attachmentId={props.attachmentId}
          load={slots.attachment}
          alt={i18n.t("thread.user.image")}
          onUrl={setUrl}
          onFailed={() => setFailed(true)}
        />
      </button>
      <Lightbox
        open={open()}
        onOpenChange={setOpen}
        src={url()}
        alt={i18n.t("thread.user.image")}
        closeLabel={i18n.t("ui.close")}
        fallback={
          <Show when={failed()} fallback={<Spinner />}>
            <span>{i18n.t("thread.user.imageMissing")}</span>
          </Show>
        }
      />
    </>
  );
}

function Thinking(props: { readonly text: string; readonly streaming: boolean }): JSX.Element {
  const i18n = useI18n();
  const [open, setOpen] = createSignal(false);
  return (
    <div class="thinking">
      <button
        type="button"
        class="thinking-toggle"
        aria-expanded={open() ? "true" : "false"}
        title={open() ? i18n.t("thread.thinking.hide") : i18n.t("thread.thinking.show")}
        onClick={() => setOpen(!open())}
      >
        <Icon name="brain" />
        {props.streaming ? i18n.t("thread.thinking.live") : i18n.t("thread.thinking.done")}
        <Icon name={open() ? "chevron-down" : "chevron-right"} />
      </button>
      <Show when={open()}>
        <p class="thinking-text">{props.text}</p>
      </Show>
    </div>
  );
}

const APPROVAL_ICON: Readonly<Record<Approval["status"], IconName>> = {
  pending: "hand-stop",
  approved: "shield-check",
  denied: "ban",
};

const APPROVAL_TITLE = {
  command: "thread.approval.title.command",
  "file-write": "thread.approval.title.file-write",
  tool: "thread.approval.title.tool",
  other: "thread.approval.title.generic",
  question: "thread.approval.title.question",
} as const satisfies Readonly<Record<Approval["kind"], TranslationKey>>;

/** Title of the error card of each kind. */
export const ERROR_TITLE = {
  rate_limit: "thread.error.rate_limit",
  auth: "thread.error.auth",
  overloaded: "thread.error.overloaded",
  not_installed: "thread.error.not_installed",
  other: "thread.error.unknown",
} as const satisfies Readonly<Record<ErrorPart["kind"], TranslationKey>>;

/** Read-only approval card: the fallback without a renderer in `slots.ts` (the thread uses `ApprovalCard`). */
export function ReadOnlyApprovalCard(props: ApprovalSlotProps): JSX.Element {
  const i18n = useI18n();
  return (
    <Show when={props.approval}>
      {(approval) => (
        <div class={["card", "approval", { resolved: approval().status !== "pending" }]}>
          <div class="card-head">
            <Icon name={APPROVAL_ICON[approval().status]} />
            <b>{i18n.t(APPROVAL_TITLE[approval().kind])}</b>
            <span class="cap head-end">
              <Switch>
                <Match when={approval().status === "pending"}>{i18n.t("thread.approval.pending")}</Match>
                <Match when={approval().decidedAt}>
                  {(at) => (
                    <>
                      {i18n.t(
                        approval().status === "approved" ? "thread.approval.approved" : "thread.approval.denied",
                        {
                          time: i18n.format.time(new Date(at())),
                        },
                      )}
                    </>
                  )}
                </Match>
              </Switch>
            </span>
          </div>
          <div class="card-body">
            <div class="cmd">{approval().summary}</div>
          </div>
        </div>
      )}
    </Show>
  );
}

function ApprovalBlock(props: ApprovalSlotProps): JSX.Element {
  const slots = useTimelineSlots();
  return (
    <Show when={slots.approval} fallback={<ReadOnlyApprovalCard {...props} />}>
      {(render) => render()(props)}
    </Show>
  );
}

const ERROR_ICON: Readonly<Record<ErrorPart["kind"], IconName>> = {
  rate_limit: "clock-hour-4",
  auth: "key",
  overloaded: "alert-triangle",
  not_installed: "plug-x",
  other: "alert-circle",
};

const sameDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** Error card of a turn: what happened, the provider's message, when a usage limit frees up, "Tentar de novo". */
export function ErrorCard(props: {
  readonly error: ErrorPart;
  /** Shows "Tentar de novo" (only on the last error, and only when the error is retryable). */
  readonly canRetry: boolean;
  readonly onRetry?: (() => void) | undefined;
  readonly busy?: boolean | undefined;
}): JSX.Element {
  const i18n = useI18n();
  const resets = createMemo(() => {
    const at = props.error.resetsAt;
    if (at === undefined) return undefined;
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return undefined;
    return sameDay(date, new Date())
      ? i18n.t("thread.error.resetsAt", { time: i18n.format.time(date) })
      : i18n.t("thread.error.resetsOn", { date: i18n.format.dateTime(date) });
  });
  const tone = () => (props.error.kind === "rate_limit" || props.error.kind === "auth" ? "warn" : "danger");
  return (
    <div class={["notice", tone()]}>
      <Icon name={ERROR_ICON[props.error.kind]} />
      <span class="notice-text">
        <b>{i18n.t(ERROR_TITLE[props.error.kind])}</b>
        <Show when={resets()}>{(text) => <> {text()}</>}</Show>
        <Switch>
          <Match when={props.error.kind === "auth"}> {i18n.t("thread.error.authHint")}</Match>
          <Match when={props.error.kind === "not_installed"}> {i18n.t("thread.error.installHint")}</Match>
        </Switch>
      </span>
      <Show when={props.canRetry && props.error.retryable && props.onRetry !== undefined}>
        <Button
          variant="secondary"
          size="sm"
          icon="refresh"
          loading={props.busy === true}
          onClick={() => props.onRetry?.()}
        >
          {i18n.t("thread.error.retry")}
        </Button>
      </Show>
      <Show when={props.error.message !== ""}>
        <span class="notice-detail">{props.error.message}</span>
      </Show>
    </div>
  );
}

const MARKER_ICON: Readonly<Record<MarkerKind, IconName>> = {
  interrupted: "player-stop",
  compacted: "arrows-minimize",
  "agent-switched": "switch-horizontal",
  "worktree-removed": "git-branch",
  "handed-off": "switch-horizontal",
};

const MARKER_KEY = {
  interrupted: "thread.marker.interrupted",
  compacted: "thread.marker.compacted",
  "agent-switched": "thread.marker.agentSwitched",
  "worktree-removed": "thread.marker.worktreeRemoved",
  "handed-off": "thread.marker.handedOff",
} as const;

/** "Parada por você às 14h21" in gray under the message; the other markers as a gray notice. */
export function MarkerLine(props: {
  readonly marker: MarkerKind;
  readonly at: string;
  handoff?: MarkerPart | undefined;
}): JSX.Element {
  const i18n = useI18n();
  const inbox = useContext(InboxContext);
  const [opening, setOpening] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  async function openDm() {
    const id = props.handoff?.handoffId;
    if (!id) return;
    setOpening(true);
    setFailed(false);
    try {
      if (!inbox) throw new Error();
      const data = await inbox.api.handoff(id);
      window.location.hash = `/bots/${data.botId}?project=${data.projectId}&dm=${data.conversationId}`;
    } catch {
      setFailed(true);
    } finally {
      setOpening(false);
    }
  }
  const text = () =>
    i18n.t(MARKER_KEY[props.marker], {
      bot: props.handoff?.botName ?? i18n.t("thread.handoff.bot"),
      time: i18n.format.time(new Date(props.at)),
    });
  return (
    <Show
      when={props.marker === "interrupted"}
      fallback={
        <div class="notice sys-line">
          <Icon name={MARKER_ICON[props.marker]} />
          <span class="notice-text">{text()}</span>
          <Show when={props.handoff?.handoffId}>
            <button type="button" class="marker-link" disabled={opening()} onClick={() => void openDm()}>
              {i18n.t("thread.handoff.open")}
            </button>
            <Show when={failed()}>
              <span role="alert">{i18n.t("thread.handoff.openError")}</span>
            </Show>
          </Show>
        </div>
      }
    >
      <div class="stopped">
        <Icon name="player-stop" />
        {text()}
      </div>
    </Show>
  );
}

/**
 * The `compacted` marker (spec m1/04 §Compactação, design/guide-avisos.html `.marker`): a line across
 * the timeline, "Contexto compactado de 41 mil para 3 mil tokens · Ver resumo", with the summary the
 * agent goes on from folded below it. The summary is the model's text: rendered as Markdown, never HTML.
 */
export function CompactedMarker(props: { readonly compaction: Compaction; readonly at: string }): JSX.Element {
  const i18n = useI18n();
  const [open, setOpen] = createSignal(false);
  const id = `compaction-${createUniqueId()}`;
  const tokens = (value: number) => i18n.format.number(value, { notation: "compact", maximumFractionDigits: 1 });
  const text = () => {
    const { tokensBefore, tokensAfter } = props.compaction;
    if (tokensBefore !== undefined && tokensAfter !== undefined) {
      return i18n.t("thread.marker.compactedTokens", { before: tokens(tokensBefore), after: tokens(tokensAfter) });
    }
    if (tokensAfter !== undefined) return i18n.t("thread.marker.compactedAfter", { after: tokens(tokensAfter) });
    return i18n.t("thread.marker.compacted", { time: i18n.format.time(new Date(props.at)) });
  };
  return (
    <div class="compacted">
      <div class="marker" title={i18n.format.time(new Date(props.at))}>
        <Icon name="arrows-minimize" />
        <span>{text()}</span>
        <Show when={props.compaction.summary !== undefined && props.compaction.summary !== ""}>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            class="marker-link"
            aria-expanded={open() ? "true" : "false"}
            aria-controls={id}
            onClick={() => setOpen(!open())}
          >
            {open() ? i18n.t("thread.marker.hideSummary") : i18n.t("thread.marker.showSummary")}
          </button>
        </Show>
      </div>
      <Show when={open() ? props.compaction.summary : undefined}>
        {(summary) => (
          <section id={id} class="compacted-summary" aria-label={i18n.t("thread.marker.summaryLabel")}>
            <Markdown text={summary()} />
          </section>
        )}
      </Show>
    </div>
  );
}

export interface AgentMessageProps {
  readonly author?: string;
  readonly avatar?: JSX.Element;
  readonly item: AgentItem;
  readonly approvals: Readonly<Record<string, Approval>>;
  /** The thread waits for an answer (approval pending). */
  readonly waiting: boolean;
  /** Model of the thread, when the message does not say which one answered. */
  readonly model: string | undefined;
  readonly cwd: string | undefined;
}

/** Footer of a finished turn: "6m 12s · 41,2 mil tokens · US$ 0,12". */
function TurnFoot(props: { readonly item: AgentItem }): JSX.Element {
  const i18n = useI18n();
  const duration = useDuration();
  const text = createMemo(() => {
    const usage = props.item.usage;
    if (usage === undefined) return undefined;
    const tokens = totalTokens(usage);
    const parts = [
      duration(usage.durationMs),
      i18n.t("thread.turnFoot.tokens", {
        count: tokens,
        tokens: i18n.format.number(tokens, { notation: "compact", maximumFractionDigits: 1 }),
      }),
    ];
    if (usage.costUsd !== undefined) parts.push(i18n.format.currency(usage.costUsd, "USD"));
    return parts.join(" · ");
  });
  return (
    <Show when={text()}>
      {(value) => (
        <div class="turn-foot cap" title={i18n.t("thread.turnFoot.label")}>
          {value()}
        </div>
      )}
    </Show>
  );
}

export function AgentMessage(props: AgentMessageProps): JSX.Element {
  const i18n = useI18n();
  const model = createMemo(
    () => modelLabel(props.item.usage?.model) ?? modelLabel(props.model) ?? i18n.t("thread.defaultModel"),
  );
  const time = () => i18n.format.time(new Date(props.item.message.createdAt));
  const presence = () => (props.item.live ? (props.waiting ? "wait" : "working") : undefined);
  return (
    <article class="msg msg-agent" aria-label={props.author ?? i18n.t("thread.agentName")}>
      <div class="who">
        {props.avatar ?? (
          <Avatar
            kind="agent"
            size="lg"
            icon="sparkles"
            label={props.author ?? i18n.t("thread.agentName")}
            presence={presence()}
          />
        )}
        <b class="who-name">{props.author ?? i18n.t("thread.agentName")}</b>
        <Switch fallback={<span class="cap">{i18n.t("thread.who.meta", { model: model(), time: time() })}</span>}>
          <Match when={props.item.live && props.waiting}>
            <span class="cap wait">{i18n.t("thread.who.waiting")}</span>
          </Match>
          <Match when={props.item.live}>
            <span class="cap">{i18n.t("thread.who.writing")}</span>
          </Match>
        </Switch>
      </div>
      <div class="body">
        <For each={props.item.blocks} keyed={(block) => block.key}>
          {(block) => (
            <Switch>
              <Match when={block().kind === "text" ? (block() as Extract<Block, { kind: "text" }>) : undefined}>
                {(text) => <Markdown text={text().text} streaming={text().streaming} />}
              </Match>
              <Match when={block().kind === "thinking" ? (block() as Extract<Block, { kind: "thinking" }>) : undefined}>
                {(thinking) => <Thinking text={thinking().text} streaming={thinking().streaming} />}
              </Match>
              <Match when={block().kind === "tools" ? (block() as Extract<Block, { kind: "tools" }>) : undefined}>
                {(tools) => <ToolRun calls={tools().calls} cwd={props.cwd} live={props.item.live} />}
              </Match>
              <Match when={block().kind === "approval" ? (block() as Extract<Block, { kind: "approval" }>) : undefined}>
                {(approval) => (
                  <ApprovalBlock
                    approvalId={approval().approvalId}
                    approval={props.approvals[approval().approvalId]}
                    live={props.item.live}
                  />
                )}
              </Match>
              <Match when={block().kind === "error" ? (block() as Extract<Block, { kind: "error" }>) : undefined}>
                {(error) => <ErrorCard error={error().error} canRetry={false} />}
              </Match>
              <Match when={block().kind === "marker" ? (block() as Extract<Block, { kind: "marker" }>) : undefined}>
                {(marker) => <MarkerLine marker={marker().marker} at={props.item.message.createdAt} />}
              </Match>
            </Switch>
          )}
        </For>
      </div>
      <TurnFoot item={props.item} />
    </article>
  );
}
