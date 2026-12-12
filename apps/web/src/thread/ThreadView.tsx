/**
 * The open thread (route `/thread/:threadId`, screen 01): header with title and branch, the
 * timeline, the queue, the minimal composer and the footer. Owns the thread's store
 * (`createThreadController`): `thread.get` and its own `events.subscribe`, reloaded on every
 * reconnection.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, IconButton } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";

import { useAde } from "../lib/ade/context.ts";
import { isBusy } from "../lib/thread/state.ts";
import { createThreadController, type ThreadController } from "../lib/thread/store.ts";
import { MiniComposer } from "./MiniComposer.tsx";
import { ThreadFooter } from "./ThreadFooter.tsx";
import { Timeline, type TimelineControls } from "./Timeline.tsx";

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

/** Messages sent while the agent worked (`queue.updated`). Editing and "Mandar agora" are the 1.4.4. */
export function QueueStrip(props: { readonly queue: ThreadController["state"]["queue"] }): JSX.Element {
  const i18n = useI18n();
  const first = createMemo(() => {
    const item = props.queue[0];
    if (item === undefined) return undefined;
    return item.parts
      .filter((part) => part.type === "text")
      .map((part) => (part.type === "text" ? part.text : ""))
      .join(" ");
  });
  return (
    <Show when={first() !== undefined}>
      <div class="queued">
        <Icon name="clock-hour-4" />
        <span>{i18n.t("thread.composer.queued", { text: first() ?? "" })}</span>
        <Show when={props.queue.length > 1}>
          <span class="cap">{i18n.t("thread.composer.queuedMore", { count: props.queue.length - 1 })}</span>
        </Show>
      </div>
    </Show>
  );
}

export function ThreadView(props: { readonly threadId: string }): JSX.Element {
  const i18n = useI18n();
  const ade = useAde();
  const controller = createThreadController(ade.client, props.threadId);
  const state = controller.state;
  const busy = createMemo(() => isBusy(state));
  const [retrying, setRetrying] = createSignal(false);
  let timeline: TimelineControls | undefined;

  const send = async (text: string): Promise<boolean> => {
    const accepted = await controller.send([{ type: "text", text }]);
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
    return busy() ? i18n.t("thread.composer.placeholderBusy") : i18n.t("thread.composer.placeholder");
  };

  return (
    <div class="thread-view">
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
      </header>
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
          <Timeline
            state={state}
            onRetry={() => void retry()}
            retrying={retrying()}
            onStop={() => void controller.interrupt()}
            controls={(controls) => {
              timeline = controls;
            }}
          />
        </Match>
      </Switch>
      <MiniComposer
        placeholder={placeholder()}
        disabled={ade.client === undefined || offline() || state.status !== "ready"}
        busy={busy()}
        autofocus
        onSend={send}
        onStop={() => void controller.interrupt()}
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
            <QueueStrip queue={state.queue} />
          </>
        }
        footer={<ThreadFooter thread={state.thread} lastUsage={state.lastUsage} />}
      />
    </div>
  );
}
