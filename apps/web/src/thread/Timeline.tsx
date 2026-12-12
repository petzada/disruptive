/**
 * The timeline of a thread (spec m1/03 §Timeline, screen 01): the rows of `buildTimeline`, the
 * "working" line while a turn runs ("Ainda trabalhando: ..." after 20 s without news, with Parar),
 * and the scroll rule of `lib/thread/follow.ts`: it sticks to the end while the agent streams and,
 * if you scroll up, stops and offers "Ir para o fim · N novas".
 *
 * No virtualization: screen 01 asks for 180 messages with "Ir para o fim", not for virtual rows,
 * and a list of a few hundred rows renders fine. `content-visibility: auto` was tried and dropped:
 * its estimated heights made rows render empty and broke sticking to the end.
 *
 * Accessibility: the streamed text is not announced chunk by chunk; a polite live region says when
 * the agent starts, waits, stops or answers (with the answer), and the list is `aria-busy` while it
 * streams.
 */
import type { Approval } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, onCleanup, onSettled, Show, Switch } from "solid-js";
import { SetupBlock, type SetupBlockAction } from "../context/SetupBlock.tsx";
import {
  type FollowState,
  onScroll as followScroll,
  initialFollow,
  jumpToEnd,
  unseenCount,
} from "../lib/thread/follow.ts";
import { isBusy, type ThreadState } from "../lib/thread/state.ts";
import { buildTimeline, heldItem, type TimelineItem } from "../lib/thread/timeline.ts";
import { type ToolKind, toolKind, toolTarget } from "../lib/thread/tools.ts";
import { AgentMessage, CompactedMarker, ERROR_TITLE, ErrorCard, MarkerLine, UserMessage } from "./Messages.tsx";
import { useDuration } from "./ToolRun.tsx";

/** Seconds without news before "Ainda trabalhando". */
export const SLOW_AFTER_MS = 20_000;

export interface TimelineProps {
  readonly state: Pick<ThreadState, "thread" | "messages" | "approvals" | "turn"> &
    Partial<Pick<ThreadState, "compacting" | "setupOutput">>;
  /** "Tentar de novo"/"Continuar mesmo assim" of the setup block. Absent: the block has no buttons. */
  readonly setup?: TimelineSetupActions | undefined;
  /** "Tentar de novo" of the last error card. */
  readonly onRetry?: (() => void) | undefined;
  readonly retrying?: boolean | undefined;
  /** Parar (`turn.interrupt`) on the "working" line. */
  readonly onStop?: (() => void) | undefined;
  /** Fixed clock (gallery and tests). By default a clock that ticks every second while a turn runs. */
  readonly now?: number | undefined;
  /** Receives the controls of the timeline (the composer jumps to the end after sending). */
  readonly controls?: ((controls: TimelineControls) => void) | undefined;
}

export interface TimelineSetupActions {
  readonly busy: SetupBlockAction | undefined;
  readonly onRetry: () => void;
  readonly onSkip: () => void;
  readonly offline: boolean;
}

export interface TimelineControls {
  /** Scrolls to the end and follows it again. */
  readonly jumpToEnd: () => void;
}

type AgentItem = Extract<TimelineItem, { kind: "agent" }>;

interface Activity {
  readonly kind: ToolKind;
  readonly target: string | undefined;
}

/** What the agent is doing now, from the last running tool: "rodando `bun test`". */
function currentActivity(items: ReadonlyArray<TimelineItem>, cwd: string | undefined): Activity | undefined {
  const last = items[items.length - 1];
  if (last?.kind !== "agent") return undefined;
  for (let index = last.message.parts.length - 1; index >= 0; index--) {
    const part = last.message.parts[index];
    if (part?.type === "toolCall" && part.status === "running") {
      return { kind: toolKind(part.name), target: toolTarget(part, cwd) };
    }
  }
  return undefined;
}

export function Timeline(props: TimelineProps): JSX.Element {
  const i18n = useI18n();
  const duration = useDuration();
  const items = createMemo(() => buildTimeline(props.state.messages, props.state.turn?.turnId));
  // The worktree setup and the first message it holds (spec m1/02 §Setup, issue #145).
  const setup = () => props.state.thread?.setup;
  const held = createMemo(() => heldItem(props.state.thread));
  const busy = createMemo(() => isBusy(props.state));
  const waiting = createMemo(() => props.state.thread?.status === "waiting");
  // Compacting between turns (no turn): the "working" line says so, without Parar.
  const compacting = createMemo(() => props.state.compacting === true && props.state.turn === undefined);
  const cwd = () => props.state.thread?.workspace.path;

  // Clock for the "working" line: ticks only while a turn runs.
  const [tick, setTick] = createSignal(Date.now());
  onSettled(() => {
    const id = setInterval(() => {
      if (props.now === undefined && busy()) setTick(Date.now());
    }, 1000);
    return () => clearInterval(id);
  });
  const now = () => props.now ?? tick();

  const working = createMemo(() => {
    if (!busy()) return undefined;
    const turn = props.state.turn;
    const startedAt = turn === undefined ? now() : Date.parse(turn.startedAt);
    const lastEventAt = turn === undefined ? now() : Date.parse(turn.lastEventAt);
    const elapsed = Math.max(0, now() - startedAt);
    const quiet = Math.max(0, now() - lastEventAt);
    const activity = currentActivity(items(), cwd());
    return { elapsed, slow: !compacting() && quiet >= SLOW_AFTER_MS, activity };
  });

  /** "rodando bun test", "pensando". */
  const activityText = (activity: Activity | undefined): string => {
    if (activity === undefined) return i18n.t("thread.working.thinking");
    const verb = i18n.t(`thread.tool.one.${activity.kind}.running`);
    const lower = `${verb.charAt(0).toLocaleLowerCase(i18n.locale())}${verb.slice(1)}`;
    return activity.target === undefined ? lower : `${lower} ${activity.target}`;
  };

  // Scroll: follow the end, unless the user scrolled up.
  let scroller: HTMLDivElement | undefined;
  let content: HTMLDivElement | undefined;
  const [follow, setFollow] = createSignal<FollowState>(initialFollow());
  const unseen = createMemo(() => unseenCount(follow(), items().length));

  const stickToEnd = () => {
    if (scroller === undefined) return;
    scroller.scrollTop = scroller.scrollHeight;
  };

  const onScroll = () => {
    if (scroller === undefined) return;
    setFollow((state) =>
      followScroll(
        state,
        {
          scrollTop: scroller?.scrollTop ?? 0,
          scrollHeight: scroller?.scrollHeight ?? 0,
          clientHeight: scroller?.clientHeight ?? 0,
        },
        items().length,
      ),
    );
  };

  const jump = () => {
    setFollow((state) => jumpToEnd(state, items().length));
    stickToEnd();
    scroller?.focus({ preventScroll: true });
  };

  onSettled(() => {
    if (content === undefined || typeof ResizeObserver === "undefined") return;
    // The content grew (new rows, streamed text): stay at the end while following.
    const observer = new ResizeObserver(() => {
      if (follow().following) stickToEnd();
    });
    observer.observe(content);
    stickToEnd();
    return () => observer.disconnect();
  });

  props.controls?.({
    jumpToEnd: () => {
      setFollow((state) => jumpToEnd(state, items().length));
      // After the new row is in.
      requestAnimationFrame(stickToEnd);
    },
  });
  onCleanup(() => {
    scroller = undefined;
  });

  const lastAgentText = createMemo(() => {
    const list = items();
    for (let index = list.length - 1; index >= 0; index--) {
      const item = list[index];
      if (item?.kind === "agent") {
        return item.message.parts
          .filter((part) => part.type === "text")
          .map((part) => (part.type === "text" ? part.text : ""))
          .join(" ")
          .slice(0, 600);
      }
      if (item?.kind === "error") return undefined;
      if (item?.kind === "user") return undefined;
    }
    return undefined;
  });

  // Announced only after a turn was seen running in this view (not on load).
  const announcement = createMemo<{ sawBusy: boolean; text: string }>((previous) => {
    if (compacting()) return { sawBusy: true, text: i18n.t("thread.compaction.running") };
    if (busy()) {
      return { sawBusy: true, text: waiting() ? i18n.t("thread.live.waiting") : i18n.t("thread.live.working") };
    }
    if (previous?.sawBusy !== true) return { sawBusy: false, text: "" };
    const last = items()[items().length - 1];
    if (last?.kind === "marker" && last.marker === "compacted")
      return { sawBusy: true, text: i18n.t("thread.compaction.done") };
    if (last?.kind === "error")
      return { sawBusy: true, text: i18n.t("thread.live.failed", { text: i18n.t(ERROR_TITLE[last.error.kind]) }) };
    if (last?.kind === "marker" && last.marker === "interrupted")
      return { sawBusy: true, text: i18n.t("thread.live.stopped") };
    const text = lastAgentText();
    return { sawBusy: true, text: text === undefined || text === "" ? "" : i18n.t("thread.live.done", { text }) };
  });

  return (
    <section class="timeline" aria-label={i18n.t("thread.timeline")}>
      <div
        class="scroll"
        ref={(element) => {
          scroller = element;
        }}
        tabindex={-1}
        onScroll={onScroll}
      >
        <div
          class="col"
          ref={(element) => {
            content = element;
          }}
        >
          <Show when={items().length === 0 && !busy() && setup() === undefined && held() === undefined}>
            <p class="cap">{i18n.t("thread.empty")}</p>
          </Show>
          <Show when={setup()}>
            {(current) => (
              <section class="cx-panel setup-card" aria-label={i18n.t("context.setup.title")}>
                <SetupBlock
                  setup={current()}
                  output={props.state.setupOutput ?? ""}
                  busy={props.setup?.busy}
                  onRetry={() => props.setup?.onRetry()}
                  onSkip={() => props.setup?.onSkip()}
                  archived={props.state.thread?.status === "archived" || props.setup === undefined}
                  offline={props.setup?.offline === true}
                  openWhileRunning
                />
              </section>
            )}
          </Show>
          <Show when={held()}>
            {(item) => (
              <div class="held">
                <UserMessage item={item()} />
                <p class="held-note">
                  <Icon name="clock-hour-4" />
                  <span>
                    <strong>{i18n.t("thread.setup.held")}</strong>
                    {" · "}
                    {setup()?.status === "failed" ? i18n.t("thread.setup.heldFailed") : i18n.t("thread.setup.heldHint")}
                  </span>
                </p>
              </div>
            )}
          </Show>
          <ol class="timeline-list" aria-busy={busy() ? "true" : "false"}>
            <For each={items()} keyed={(item) => item.key}>
              {(item) => (
                <li class="tl-row">
                  <Switch>
                    <Match
                      when={item().kind === "user" ? (item() as Extract<TimelineItem, { kind: "user" }>) : undefined}
                    >
                      {(user) => <UserMessage item={user()} />}
                    </Match>
                    <Match when={item().kind === "agent" ? (item() as AgentItem) : undefined}>
                      {(agent) => (
                        <AgentMessage
                          item={agent()}
                          approvals={props.state.approvals as Readonly<Record<string, Approval>>}
                          waiting={waiting()}
                          model={props.state.thread?.model}
                          cwd={cwd()}
                        />
                      )}
                    </Match>
                    <Match
                      when={
                        item().kind === "marker" ? (item() as Extract<TimelineItem, { kind: "marker" }>) : undefined
                      }
                    >
                      {(marker) => (
                        <Show
                          when={marker().compaction}
                          fallback={<MarkerLine marker={marker().marker} at={marker().at} />}
                        >
                          {(compaction) => <CompactedMarker compaction={compaction()} at={marker().at} />}
                        </Show>
                      )}
                    </Match>
                    <Match
                      when={item().kind === "error" ? (item() as Extract<TimelineItem, { kind: "error" }>) : undefined}
                    >
                      {(error) => (
                        <div class="sys-line">
                          <ErrorCard
                            error={error().error}
                            canRetry={error().latest && !busy()}
                            onRetry={props.onRetry}
                            busy={props.retrying}
                          />
                        </div>
                      )}
                    </Match>
                  </Switch>
                </li>
              )}
            </For>
          </ol>
          <Show when={working()}>
            {(state) => (
              <div class={["working", { slow: state().slow }]}>
                <Show when={waiting()} fallback={<span class="spin" aria-hidden="true" />}>
                  <Icon name="hand-stop" />
                </Show>
                <span class="working-text">
                  <Switch fallback={i18n.t("thread.working.text", { duration: duration(state().elapsed) })}>
                    <Match when={compacting()}>{i18n.t("thread.compaction.running")}</Match>
                    <Match when={waiting()}>
                      {i18n.t("thread.working.waiting", { duration: duration(state().elapsed) })}
                    </Match>
                    <Match when={state().slow}>
                      {i18n.t("thread.working.slow", {
                        activity: activityText(state().activity),
                        duration: duration(state().elapsed),
                      })}
                    </Match>
                  </Switch>
                </span>
                <Show when={state().slow && props.onStop !== undefined}>
                  <Button variant="secondary" size="sm" icon="player-stop" onClick={() => props.onStop?.()}>
                    {i18n.t("thread.composer.stop")}
                  </Button>
                </Show>
              </div>
            )}
          </Show>
        </div>
      </div>
      <Show when={!follow().following}>
        <button type="button" class="tojump" onClick={jump}>
          <Icon name="arrow-down" />
          {unseen() > 0 ? i18n.t("thread.jump.unseen", { count: unseen() }) : i18n.t("thread.jump.label")}
        </button>
      </Show>
      <div class="visually-hidden" role="status" aria-live="polite">
        {announcement().text}
      </div>
    </section>
  );
}
