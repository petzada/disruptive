/**
 * The open thread (route `/thread/:threadId`, screen 01): header with title and branch, the
 * timeline, the queue, the minimal composer and the footer. Owns the thread's store
 * (`createThreadController`): `thread.get` and its own `events.subscribe`, reloaded on every
 * reconnection.
 *
 * Approvals (spec m1/03 §Permissão): the timeline renders `ApprovalCard` through its slot; the
 * header shows "Esperando você" while a request waits (click or Ctrl+Shift+A goes to it). A request
 * that arrives while the thread is open is announced (assertive) and takes the focus, unless you are
 * typing. The "+" of the footer changes the permission mode of the thread.
 *
 * Commands (`/`, 1.4.3): the composer lists `commands.list` of the thread. The built-ins run here:
 * `/review` opens the diff (`onReview`), `/model` and `/permissions` open their menus, `/clear` opens a
 * new thread in the project (`onNewThread`) and `/compact` compacts the conversation (`thread.compact`).
 *
 * Compaction (1.4.5): while it runs, the composer says so and what you send goes to the queue (there
 * is no turn to stop); a failure shows a notice above the composer.
 */
import type { BuiltinCommand, MessageDelivery, Part } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, IconButton } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, useContext } from "solid-js";

import { CiChip } from "../context/CiChip.tsx";
import { useAde } from "../lib/ade/context.ts";
import { InboxContext } from "../lib/bots/conversation.ts";
import { useBotRoster } from "../lib/bots/roster.ts";
import type { AttachmentApi } from "../lib/composer/attachments.ts";
import { type Prefs, usePrefs } from "../lib/prefs/context.ts";
import { type Projects, useProjects } from "../lib/projects/store.ts";
import { isGoToApprovalShortcut, waitingApprovals } from "../lib/thread/approvals.ts";
import { isBusy } from "../lib/thread/state.ts";
import { createThreadController } from "../lib/thread/store.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { Composer } from "./Composer.tsx";
import { HandoffDialog, localHandoff } from "./HandoffDialog.tsx";
import { ModelMenu } from "./ModelMenu.tsx";
import { PermissionMenu } from "./PermissionMenu.tsx";
import { QueueList } from "./QueueList.tsx";
import { type ApprovalSlotProps, TimelineSlotsContext } from "./slots.ts";
import { ThreadFooter } from "./ThreadFooter.tsx";
import { Timeline, type TimelineControls } from "./Timeline.tsx";

/** The projects store when there is one (the app); tests and galleries may render without it. */
function maybeProjects(): Projects | undefined {
  try {
    return useProjects();
  } catch {
    return undefined;
  }
}

/** The preferences when there are some (the app); galleries render without them. */
function maybePrefs(): Prefs | undefined {
  try {
    return usePrefs();
  } catch {
    return undefined;
  }
}

/** True when the focus is in a field with text: a new request must not steal it. */
function typing(): boolean {
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) return active.value.trim() !== "";
  return active instanceof HTMLElement && active.isContentEditable;
}

/** First load: skeleton in the final layout of the conversation (no jump when it arrives). */
export function TimelineSkeleton(): JSX.Element {
  const i18n = useI18n();
  return (
    <div class="scroll" role="status" aria-label={i18n.t("thread.loading")}>
      <div class="col" aria-hidden="true">
        <For each={[0, 1]}>
          {() => (
            <div class="msg">
              <div class="skel-msg">
                <div class="skel-avatar" />
                <div class="skel-line" style={{ width: "30%", "margin-top": "7px" }} />
              </div>
              <div class="skel-body">
                <div class="skel-line" style={{ width: "92%" }} />
                <div class="skel-line" style={{ width: "84%" }} />
                <div class="skel-line" style={{ width: "60%" }} />
                <div class="skel-block" />
              </div>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

export interface ThreadViewProps {
  readonly threadId: string;
  /** `/review`: opens the diff screen. */
  readonly onReview?: (() => void) | undefined;
  /** `/clear`: a new thread in the project (the "Nova thread" page). */
  readonly onNewThread?: ((projectId: string) => void) | undefined;
}

export function ThreadView(props: ThreadViewProps): JSX.Element {
  const i18n = useI18n();
  const ade = useAde();
  const controller = createThreadController(ade.client, props.threadId);
  const state = controller.state;
  const busy = createMemo(() => isBusy(state));
  /** Compacting between turns: nothing to stop. */
  const compactingNow = createMemo(() => state.compacting && state.turn === undefined);
  const [retrying, setRetrying] = createSignal(false);
  let timeline: TimelineControls | undefined;
  let root: HTMLDivElement | undefined;
  const projects = maybeProjects();
  const prefs = maybePrefs();
  const projectDefault = () => {
    const projectId = state.thread?.projectId;
    return projectId === undefined ? undefined : projects?.state.projects[projectId]?.permissionModeDefault;
  };

  // Requests that wait for you, in the order of the timeline.
  const waiting = createMemo(() => waitingApprovals(state.messages, state.approvals, state.turn?.turnId));
  const [announcement, setAnnouncement] = createSignal("");

  const cardOf = (approvalId: string): HTMLElement | undefined =>
    root?.querySelector<HTMLElement>(`[data-approval-id="${CSS.escape(approvalId)}"]`) ?? undefined;

  /** Scrolls to the request and focuses its card (Ctrl+Enter approves from there). */
  const goToApproval = (approvalId: string | undefined = waiting()[0]) => {
    if (approvalId === undefined) return;
    const card = cardOf(approvalId);
    if (card === undefined) return;
    card.scrollIntoView({ block: "center", behavior: "smooth" });
    card.focus({ preventScroll: true });
  };

  // A request that arrives while the thread is open: announce it and bring the focus to it. Not
  // the ones already there when the thread loads (or reloads after a reconnection).
  createEffect(
    () => ({ ready: state.status === "ready", ids: waiting() }),
    (current, previous) => {
      if (!current.ready || previous?.ready !== true) return;
      const arrived = current.ids.find((id) => !previous.ids.includes(id));
      if (arrived === undefined) return;
      const approval = state.approvals[arrived];
      if (approval === undefined) return;
      const question = approval.questions?.[0]?.question;
      setAnnouncement(
        approval.kind === "question" && question !== undefined
          ? i18n.t("thread.approval.arrivedQuestion", { question })
          : i18n.t("thread.approval.arrived", { title: approval.summary }),
      );
      if (!typing()) requestAnimationFrame(() => goToApproval(arrived));
    },
  );

  const onWindowKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !isGoToApprovalShortcut(event) || waiting().length === 0) return;
    event.preventDefault();
    goToApproval();
  };
  window.addEventListener("keydown", onWindowKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onWindowKeyDown));

  const inbox = useContext(InboxContext);
  const roster = useBotRoster();
  const [handoff, setHandoff] = createSignal(false);
  const [modelOpen, setModelOpen] = createSignal(false);
  const [permissionOpen, setPermissionOpen] = createSignal(false);
  const listCommands = () => {
    const client = ade.client;
    if (client === undefined) return Promise.reject(new Error("no server"));
    return client.run((api) => api["commands.list"]({ threadId: props.threadId }));
  };
  const builtinActions = createMemo(() => {
    const actions: Partial<Record<BuiltinCommand, () => void>> = {
      model: () => setModelOpen(true),
      permissions: () => setPermissionOpen(true),
      compact: () => void controller.compact(),
    };
    const review = props.onReview;
    if (review !== undefined) actions.review = review;
    const newThread = props.onNewThread;
    const projectId = state.thread?.projectId;
    if (newThread !== undefined && projectId !== undefined) actions.clear = () => newThread(projectId);
    return actions;
  });

  const send = async (parts: Part[], delivery: MessageDelivery): Promise<boolean> => {
    const accepted = await controller.send(parts, delivery);
    if (accepted) timeline?.jumpToEnd();
    return accepted;
  };

  const retry = async () => {
    setRetrying(true);
    try {
      if (await controller.retry()) timeline?.jumpToEnd();
    } finally {
      setRetrying(false);
    }
  };

  const offline = () => ade.state() !== "open";
  const placeholder = () => {
    if (ade.client === undefined || offline()) return i18n.t("thread.composer.noServer");
    if (compactingNow()) return i18n.t("thread.composer.placeholderCompacting");
    return busy() ? i18n.t("thread.composer.placeholderBusy") : i18n.t("thread.composer.placeholder");
  };

  const offlineOrNoServer = () => ade.client === undefined || offline();
  // Attachments of this thread (1.4.2): uploaded from the composer, loaded back by the timeline.
  const loadAttachment = (attachmentId: string) => {
    const client = ade.client;
    if (client === undefined) return Promise.reject(new Error("no server"));
    return client.run((api) => api["attachment.get"]({ threadId: props.threadId, attachmentId }));
  };
  const attachments: AttachmentApi = {
    upload: (input) => {
      const client = ade.client;
      if (client === undefined) return Promise.reject(new Error("no server"));
      return client.run((api) => api["attachment.upload"]({ threadId: props.threadId, ...input }));
    },
    load: loadAttachment,
  };
  const slots = {
    attachment: loadAttachment,
    approval: (slot: ApprovalSlotProps) => (
      <ApprovalCard
        approval={slot.approval}
        approvalId={slot.approvalId}
        live={slot.live}
        offline={offlineOrNoServer()}
        onDecide={controller.decide}
      />
    ),
  };

  return (
    <div
      class="thread-view"
      ref={(element) => {
        root = element;
      }}
    >
      <header class="thread-head">
        <h1 class="thread-title" title={state.thread?.title}>
          {state.thread?.title ?? ""}
        </h1>
        <Show when={state.thread?.workspace.kind === "worktree" ? state.thread.workspace : undefined} keyed>
          {(workspace) => (
            <span class="chip" title={i18n.t("thread.branch")}>
              <Icon name="git-branch" />
              <span>{"branch" in workspace ? workspace.branch : ""}</span>
            </span>
          )}
        </Show>
        <CiChip pr={state.thread?.pr} onOpen={() => prefs?.setPanel("right", true)} />
        <span class="head-spacer" />
        <Button
          size="sm"
          icon="robot"
          disabled={offlineOrNoServer() || state.status !== "ready"}
          onClick={() => setHandoff(true)}
        >
          {i18n.t("thread.handoff.title")}
        </Button>
        <Show when={waiting().length > 0}>
          <button
            type="button"
            class="chip waiting-chip"
            title={i18n.t("thread.waitingYou.hint")}
            aria-keyshortcuts="Control+Shift+A"
            onClick={() => goToApproval()}
          >
            <Icon name="hand-stop" />
            <span>{i18n.t("thread.waitingYou.count", { count: waiting().length })}</span>
          </button>
        </Show>
      </header>
      <div class="visually-hidden" aria-live="assertive" aria-atomic="true">
        {announcement()}
      </div>
      <Switch>
        <Match when={state.status === "loading"}>
          <TimelineSkeleton />
        </Match>
        <Match when={state.status === "notFound"}>
          <div class="scroll">
            <div class="empty">
              <p class="empty-text">{i18n.t("thread.notFound")}</p>
            </div>
          </div>
        </Match>
        <Match when={state.status === "error"}>
          <div class="scroll">
            <div class="empty">
              <div class="empty-ico">
                <Icon name="alert-circle" />
              </div>
              <h2 class="empty-title">{i18n.t("thread.loadFailed")}</h2>
              <p class="empty-text">
                {ade.client === undefined ? i18n.t("thread.noServer") : i18n.t("thread.loadFailedText")}
              </p>
              <Show when={ade.client !== undefined}>
                <p>
                  <Button icon="refresh" onClick={() => void controller.reload()}>
                    {i18n.t("thread.retry")}
                  </Button>
                </p>
              </Show>
            </div>
          </div>
        </Match>
        <Match when={state.status === "ready"}>
          <TimelineSlotsContext value={slots}>
            <Timeline
              state={state}
              onRetry={() => void retry()}
              retrying={retrying()}
              onStop={() => void controller.interrupt()}
              setup={{
                busy: controller.setupAction(),
                onRetry: () => void controller.rerunSetup(),
                onSkip: () => void controller.skipSetup(),
                offline: offlineOrNoServer(),
              }}
              controls={(controls) => {
                timeline = controls;
              }}
            />
          </TimelineSlotsContext>
        </Match>
      </Switch>
      <Show when={handoff() && ade.client} keyed>
        {(client) => (
          <HandoffDialog
            local={localHandoff(client, props.threadId)}
            api={inbox?.api}
            bots={roster?.state.items ?? []}
            online={roster?.state.connection === "connected"}
            onClose={() => setHandoff(false)}
            onSent={() => {
              setHandoff(false);
              void controller.reload().then(() => timeline?.jumpToEnd());
            }}
          />
        )}
      </Show>
      <Composer
        onHandoff={() => setHandoff(true)}
        scope={{ threadId: props.threadId }}
        placeholder={placeholder()}
        disabled={ade.client === undefined || offline() || state.status !== "ready"}
        busy={busy()}
        autofocus
        onSend={send}
        onStop={compactingNow() ? undefined : () => void controller.interrupt()}
        search={controller.searchFiles}
        commands={ade.client === undefined ? undefined : listCommands}
        builtinActions={builtinActions()}
        attachments={ade.client === undefined ? undefined : attachments}
        actions={
          <Show when={state.thread}>
            {(thread) => (
              <ModelMenu
                model={thread().model}
                effort={thread().effort}
                lastModel={state.lastUsage?.model}
                disabled={offlineOrNoServer()}
                onChange={controller.setModel}
                open={modelOpen()}
                onOpenChange={setModelOpen}
              />
            )}
          </Show>
        }
        header={
          <>
            <Show when={controller.failure()}>
              {(failure) => (
                <div class="notice danger" role="alert">
                  <Icon name="alert-circle" />
                  <span class="notice-text">{i18n.t(failure().key as TranslationKey, failure().vars)}</span>
                  <IconButton size="sm" icon="x" label={i18n.t("ui.close")} onClick={controller.dismissFailure} />
                </div>
              )}
            </Show>
            <Show when={state.compactError}>
              {(message) => (
                <div class="notice danger" role="alert">
                  <Icon name="alert-circle" />
                  <span class="notice-text">{i18n.t("thread.compaction.failed", { message: message() })}</span>
                  <IconButton size="sm" icon="x" label={i18n.t("ui.close")} onClick={controller.dismissCompactError} />
                </div>
              )}
            </Show>
            <QueueList
              queue={state.queue}
              paused={state.queuePaused}
              disabled={offlineOrNoServer()}
              actions={controller.queue}
            />
          </>
        }
        footer={
          <ThreadFooter
            thread={state.thread}
            lastUsage={state.lastUsage}
            actions={
              <Show when={state.thread}>
                {(thread) => (
                  <PermissionMenu
                    mode={thread().permissionMode}
                    projectDefault={projectDefault()}
                    disabled={offlineOrNoServer()}
                    onChange={controller.setPermissionMode}
                    open={permissionOpen()}
                    onOpenChange={setPermissionOpen}
                  />
                )}
              </Show>
            }
          />
        }
      />
    </div>
  );
}
