/**
 * A run of tool calls in sequence (spec m1/03 §Ferramentas, design/guide-mensagem.html §Passos): a
 * trail of steps with status icon, verb and target, time or result on the right. Calls in sequence
 * of the same kind are one step ("Leu 6 arquivos"). Clicking a step opens its detail (files, the
 * command and its output truncated with "ver tudo", the mini diff of an edit). Only the last 3 steps
 * show ("Mostrar N passos anteriores"); a finished run of several steps folds into one summary line
 * ("Leu 4 arquivos, rodou 2 comandos").
 */
import { useI18n } from "@disruptive/i18n";
import { Button, Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";

import { durationParts } from "../lib/thread/format.ts";
import {
  editDiff,
  editStats,
  groupSteps,
  outputText,
  summarizeRun,
  type ToolCall,
  type ToolStep,
  toolKind,
  toolTarget,
  truncateLines,
  VISIBLE_STEPS,
} from "../lib/thread/tools.ts";

/** "12s", "6m 12s" with the words of `thread.duration.*`. */
export function useDuration(): (ms: number) => string {
  const i18n = useI18n();
  return (ms) => {
    const parts = durationParts(ms);
    const s = parts.key === "ms" ? i18n.format.number(parts.tenths) : String(parts.s);
    return i18n.t(`thread.duration.${parts.key}`, {
      h: parts.h,
      m: String(parts.m).padStart(parts.key === "h" ? 2 : 1, "0"),
      s: parts.key === "m" ? s.padStart(2, "0") : s,
    });
  };
}

function StepIcon(props: { readonly status: ToolStep["status"] }): JSX.Element {
  return (
    <Switch fallback={<Icon name="circle-check" />}>
      <Match when={props.status === "running"}>
        <span class="spin" aria-hidden="true" />
      </Match>
      <Match when={props.status === "error"}>
        <Icon name="circle-x" />
      </Match>
    </Switch>
  );
}

/** Output of a call, cut at 12 lines with "Ver tudo (N linhas a mais)". */
function Output(props: { readonly text: string }): JSX.Element {
  const i18n = useI18n();
  const [all, setAll] = createSignal(false);
  const cut = createMemo(() => truncateLines(props.text));
  return (
    <>
      <div class="step-detail wrap">{all() ? props.text : cut().text}</div>
      <Show when={cut().hidden > 0}>
        <div class="step-more">
          <Button variant="ghost" size="sm" aria-expanded={all() ? "true" : "false"} onClick={() => setAll(!all())}>
            {all() ? i18n.t("thread.tool.showLess") : i18n.t("thread.tool.showAll", { count: cut().hidden })}
          </Button>
        </div>
      </Show>
    </>
  );
}

function CallDetail(props: { readonly call: ToolCall; readonly cwd: string | undefined }): JSX.Element {
  const i18n = useI18n();
  const kind = () => toolKind(props.call.name);
  const output = createMemo(() => outputText(props.call.output));
  const diff = createMemo(() => editDiff(props.call));
  const input = createMemo(() => {
    try {
      return JSON.stringify(props.call.input, null, 2) ?? "";
    } catch {
      return "";
    }
  });
  return (
    <Switch
      fallback={
        <>
          <div class="step-detail wrap">{input()}</div>
          <Show when={output() !== ""}>
            <Output text={output()} />
          </Show>
        </>
      }
    >
      <Match when={kind() === "command"}>
        <div class="step-detail wrap">
          <span class="cmd-line">$ {toolTarget(props.call, props.cwd) ?? ""}</span>
        </div>
        <Show
          when={output() !== ""}
          fallback={
            <Show when={props.call.status !== "running"}>
              <div class="step-detail">{i18n.t("thread.tool.noOutput")}</div>
            </Show>
          }
        >
          <Output text={output()} />
        </Show>
      </Match>
      <Match when={(kind() === "edit" || kind() === "write") && diff().length > 0}>
        <Output
          text={diff()
            .map((line) => `${line.kind === "add" ? "+" : "-"} ${line.text}`)
            .join("\n")}
        />
      </Match>
      <Match when={kind() === "read" || kind() === "todo"}>
        <Show when={props.call.status === "error" && output() !== ""}>
          <Output text={output()} />
        </Show>
      </Match>
    </Switch>
  );
}

/** Verb + target of a step: "Rodou `bun test`", "Leu 4 arquivos". */
function StepLabel(props: { readonly step: ToolStep; readonly cwd: string | undefined }): JSX.Element {
  const i18n = useI18n();
  const phase = () => (props.step.status === "running" ? "running" : "done");
  const first = () => props.step.calls[0];
  const target = () => {
    const call = first();
    return call === undefined ? undefined : toolTarget(call, props.cwd);
  };
  return (
    <Show
      when={props.step.calls.length === 1}
      fallback={
        <span class="t">
          {i18n.t(`thread.tool.many.${props.step.kind}.${phase()}`, { count: props.step.calls.length })}
        </span>
      }
    >
      <span class="t" title={target()}>
        {i18n.t(`thread.tool.one.${props.step.kind}.${phase()}`)}
        <Show when={target()}>
          {(value) => (
            <>
              {" "}
              <span class="mono">{value()}</span>
            </>
          )}
        </Show>
      </span>
    </Show>
  );
}

/** Right side of a step: +12 −3 for edits, then the time, "agora" or "falhou". */
function StepRight(props: { readonly step: ToolStep }): JSX.Element {
  const i18n = useI18n();
  const duration = useDuration();
  const stats = createMemo(() => {
    let additions = 0;
    let deletions = 0;
    let any = false;
    for (const call of props.step.calls) {
      const counted = editStats(call);
      if (counted === undefined) continue;
      any = true;
      additions += counted.additions;
      deletions += counted.deletions;
    }
    return any ? { additions, deletions } : undefined;
  });
  return (
    <span class="right">
      <Show when={stats()}>
        {(counted) => (
          <>
            <span class="add">+{counted().additions}</span> <span class="del">−{counted().deletions}</span>{" "}
          </>
        )}
      </Show>
      <Switch>
        <Match when={props.step.status === "running"}>{i18n.t("thread.tool.now")}</Match>
        <Match when={props.step.status === "error"}>{i18n.t("thread.tool.failed")}</Match>
        <Match when={props.step.durationMs}>{(ms) => duration(ms())}</Match>
      </Switch>
    </span>
  );
}

function stepHasDetail(step: ToolStep): boolean {
  if (step.calls.length > 1) return true;
  const call = step.calls[0];
  if (call === undefined) return false;
  const kind = toolKind(call.name);
  if (kind === "read" || kind === "todo") return call.status === "error" && call.output !== undefined;
  return true;
}

const STATUS_CLASS = { running: "now", done: "done", error: "err" } as const;

function Step(props: { readonly step: ToolStep; readonly cwd: string | undefined }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const openable = () => stepHasDetail(props.step);
  const row = () => (
    <>
      <StepIcon status={props.step.status} />
      <StepLabel step={props.step} cwd={props.cwd} />
      <StepRight step={props.step} />
    </>
  );
  return (
    <li>
      <Show when={openable()} fallback={<div class={["step", STATUS_CLASS[props.step.status]]}>{row()}</div>}>
        <button
          type="button"
          class={["step", "open-able", STATUS_CLASS[props.step.status]]}
          aria-expanded={open() ? "true" : "false"}
          onClick={() => setOpen(!open())}
        >
          {row()}
          <Icon name={open() ? "chevron-down" : "chevron-right"} class="chev" />
        </button>
        <Show when={open()}>
          <Show
            when={props.step.calls.length > 1}
            fallback={<Show when={props.step.calls[0]}>{(call) => <CallDetail call={call()} cwd={props.cwd} />}</Show>}
          >
            <ul class="step-files">
              <For each={props.step.calls} keyed={(call) => call.callId}>
                {(call) => <li>{toolTarget(call(), props.cwd) ?? call().name}</li>}
              </For>
            </ul>
          </Show>
        </Show>
      </Show>
    </li>
  );
}

/** "Leu 4 arquivos, rodou 2 comandos" (first letter up). */
function useRunSummary(): (calls: ReadonlyArray<ToolCall>) => string {
  const i18n = useI18n();
  return (calls) => {
    const text = summarizeRun(calls)
      .map((item) => i18n.t(`thread.tool.summary.${item.kind}`, { count: item.count }))
      .join(i18n.t("thread.tool.summaryJoin"));
    return text.charAt(0).toLocaleUpperCase(i18n.locale()) + text.slice(1);
  };
}

export interface ToolRunProps {
  readonly calls: ReadonlyArray<ToolCall>;
  /** Worktree of the thread: paths show relative to it. */
  readonly cwd?: string | undefined;
  /** The turn is still running (the run may grow). */
  readonly live?: boolean | undefined;
}

export function ToolRun(props: ToolRunProps): JSX.Element {
  const i18n = useI18n();
  const duration = useDuration();
  const summary = useRunSummary();
  const steps = createMemo(() => groupSteps(props.calls));
  const running = createMemo(() => steps().some((step) => step.status === "running"));
  const failed = createMemo(() => props.calls.filter((call) => call.status === "error").length);
  // A finished run of several steps folds into one line; a live one shows its last steps.
  const foldable = createMemo(() => !running() && props.live !== true && steps().length > 1);
  const [unfolded, setUnfolded] = createSignal(false);
  const [showEarlier, setShowEarlier] = createSignal(false);
  // One hidden step is not worth a button: fold only from two on.
  const hidden = createMemo(() => {
    const extra = steps().length - VISIBLE_STEPS;
    return showEarlier() || extra < 2 ? 0 : extra;
  });
  const visible = createMemo(() => steps().slice(hidden()));
  const total = createMemo(() => {
    let ms: number | undefined;
    for (const step of steps()) if (step.durationMs !== undefined) ms = (ms ?? 0) + step.durationMs;
    return ms;
  });

  const trail = () => (
    <ul class="steps">
      <Show when={hidden() > 0 || showEarlier()}>
        <li>
          <button
            type="button"
            class="steps-more"
            aria-expanded={showEarlier() ? "true" : "false"}
            onClick={() => setShowEarlier(!showEarlier())}
          >
            <Icon name={showEarlier() ? "chevron-up" : "chevron-down"} />
            {showEarlier() ? i18n.t("thread.tool.hideEarlier") : i18n.t("thread.tool.earlier", { count: hidden() })}
          </button>
        </li>
      </Show>
      <For each={visible()} keyed={(step) => step.calls[0]?.callId}>
        {(step) => <Step step={step()} cwd={props.cwd} />}
      </For>
    </ul>
  );

  return (
    <Show when={foldable()} fallback={trail()}>
      <ul class="steps">
        <li>
          <button
            type="button"
            class={["step", "open-able", failed() > 0 ? "err" : "done"]}
            aria-expanded={unfolded() ? "true" : "false"}
            onClick={() => setUnfolded(!unfolded())}
          >
            <Icon name={failed() > 0 ? "circle-x" : "circle-check"} />
            <span class="t">
              {summary(props.calls)}
              <Show when={failed() > 0}> · {i18n.t("thread.tool.summaryError", { count: failed() })}</Show>
            </span>
            <span class="right">
              <Show when={total()}>{(ms) => duration(ms())}</Show>
            </span>
            <Icon name={unfolded() ? "chevron-down" : "chevron-right"} class="chev" />
          </button>
        </li>
      </ul>
      <Show when={unfolded()}>{trail()}</Show>
    </Show>
  );
}
