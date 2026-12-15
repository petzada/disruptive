/**
 * The queue of the thread, stuck to the top of the composer (spec m1/04 §Fila; design/guide-composer.html
 * "Fila e faixa"): the messages sent while the agent worked, numbered in the order they go, each with
 * "Mandar agora" (steer), editar and remover. A paused queue says why and offers "Continuar"; a running
 * one can be paused. The strip is never red (errors go inline in the conversation).
 */
import type { Part, QueuedMessage, QueuePauseReason } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, IconButton } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";

import { editedParts, partsPreview, partsToDraft } from "../lib/composer/draft.ts";

export interface QueueActions {
  readonly removeOnly?: boolean;
  readonly edit: (queuedId: string, parts: ReadonlyArray<Part>) => Promise<boolean>;
  readonly remove: (queuedId: string) => Promise<boolean>;
  readonly sendNow: (queuedId: string) => Promise<boolean>;
  readonly pause: () => Promise<boolean>;
  readonly resume: () => Promise<boolean>;
}

export interface QueueListProps {
  readonly queue: ReadonlyArray<QueuedMessage>;
  readonly paused: QueuePauseReason | undefined;
  readonly disabled?: boolean | undefined;
  /** The agent takes messages in the middle of the turn. Default true (Claude Code does). */
  readonly canSteer?: boolean | undefined;
  readonly actions: QueueActions | Pick<QueueActions, "remove">;
}

const PAUSE_KEYS: Record<QueuePauseReason, TranslationKey> = {
  user: "thread.queue.pausedUser",
  error: "thread.queue.pausedError",
  interrupted: "thread.queue.pausedInterrupted",
  approval: "thread.queue.pausedApproval",
};

export function QueueList(props: QueueListProps): JSX.Element {
  const i18n = useI18n();
  const [editing, setEditing] = createSignal<string | undefined>(undefined);
  const [busyId, setBusyId] = createSignal<string | undefined>(undefined);
  const full = () => ("edit" in props.actions ? props.actions : undefined);
  const steer = () => props.canSteer !== false;
  const preview = (parts: ReadonlyArray<Part>) =>
    partsPreview(parts, (count) => i18n.t("thread.queue.images", { count }));

  const act = async (id: string, run: () => Promise<boolean>) => {
    if (busyId() !== undefined) return false;
    setBusyId(id);
    try {
      return await run();
    } finally {
      setBusyId(undefined);
    }
  };

  const save = async (item: QueuedMessage, text: string) => {
    const draft = { ...partsToDraft(item.parts), text };
    const parts = editedParts(item.parts, draft);
    if (parts.length === 0) {
      if (await act(item.id, () => props.actions.remove(item.id))) setEditing(undefined);
      return;
    }
    if (await act(item.id, () => full()?.edit(item.id, parts) ?? Promise.resolve(false))) setEditing(undefined);
  };

  return (
    <Show when={props.queue.length > 0}>
      <section class="queue" aria-label={i18n.t("thread.queue.label", { count: props.queue.length })}>
        <div class={["queued", "queue-head", { paused: props.paused !== undefined }]}>
          <Icon name={props.paused === undefined ? "clock-hour-4" : "player-pause"} />
          <span class="queue-title" role="status">
            {props.paused === undefined
              ? i18n.t("thread.queue.title", { count: props.queue.length })
              : i18n.t(PAUSE_KEYS[props.paused])}
          </span>
          <Show when={full()}>
            <Show
              when={props.paused !== undefined}
              fallback={
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon="player-pause"
                  label={i18n.t("thread.queue.pause")}
                  disabled={props.disabled === true || busyId() !== undefined}
                  onClick={() => void act("pause", () => full()?.pause() ?? Promise.resolve(false))}
                />
              }
            >
              <Button
                variant="secondary"
                size="sm"
                icon="player-play"
                disabled={props.disabled === true}
                loading={busyId() === "resume"}
                onClick={() => void act("resume", () => full()?.resume() ?? Promise.resolve(false))}
              >
                {i18n.t("thread.queue.resume")}
              </Button>
            </Show>
          </Show>
        </div>
        <ol class="queue-items">
          <For each={props.queue}>
            {(item, index) => (
              <li class="queued" data-queued-id={item.id}>
                <span class="n">{index() + 1}</span>
                <Show
                  when={editing() === item.id}
                  fallback={
                    <>
                      <span class="queued-text" title={preview(item.parts)}>
                        {preview(item.parts)}
                      </span>
                      <Show when={full()}>
                        <Button
                          variant="ghost"
                          size="sm"
                          icon="bolt"
                          title={steer() ? i18n.t("thread.queue.sendNowHint") : i18n.t("thread.queue.cannotSteer")}
                          disabled={props.disabled === true || !steer() || busyId() !== undefined}
                          loading={busyId() === item.id}
                          onClick={() => void act(item.id, () => full()?.sendNow(item.id) ?? Promise.resolve(false))}
                        >
                          {i18n.t("thread.queue.sendNow")}
                        </Button>
                        <IconButton
                          variant="ghost"
                          size="sm"
                          icon="pencil"
                          label={i18n.t("thread.queue.edit")}
                          disabled={props.disabled === true || busyId() !== undefined}
                          onClick={() => setEditing(item.id)}
                        />
                      </Show>
                      <IconButton
                        variant="ghost"
                        size="sm"
                        icon="x"
                        label={i18n.t("thread.queue.remove")}
                        disabled={props.disabled === true || busyId() !== undefined}
                        onClick={() => void act(item.id, () => props.actions.remove(item.id))}
                      />
                    </>
                  }
                >
                  <QueueEditor
                    initial={partsToDraft(item.parts).text}
                    saving={busyId() === item.id}
                    onSave={(text) => void save(item, text)}
                    onCancel={() => setEditing(undefined)}
                  />
                </Show>
              </li>
            )}
          </For>
        </ol>
      </section>
    </Show>
  );
}

interface QueueEditorProps {
  readonly initial: string;
  readonly saving: boolean;
  readonly onSave: (text: string) => void;
  readonly onCancel: () => void;
}

/** Inline editing of a queued message: `Enter` saves, `Shift+Enter` breaks the line, `Esc` cancels. */
function QueueEditor(props: QueueEditorProps): JSX.Element {
  const i18n = useI18n();
  let field: HTMLTextAreaElement | undefined;
  const value = () => field?.value ?? props.initial;
  return (
    <div class="queue-edit">
      <textarea
        class="queue-edit-input"
        rows={1}
        aria-label={i18n.t("thread.queue.editLabel")}
        value={props.initial}
        autofocus
        ref={(element) => {
          field = element;
          queueMicrotask(() => {
            element.focus();
            element.setSelectionRange(element.value.length, element.value.length);
          });
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            props.onSave(value());
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            props.onCancel();
          }
        }}
      />
      <Button variant="ghost" size="sm" disabled={props.saving} onClick={() => props.onCancel()}>
        {i18n.t("thread.queue.cancel")}
      </Button>
      <Button variant="primary" size="sm" loading={props.saving} onClick={() => props.onSave(value())}>
        {i18n.t("thread.queue.save")}
      </Button>
    </div>
  );
}
