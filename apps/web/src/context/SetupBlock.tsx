/**
 * The worktree setup (spec m1/02 §Criação items 7–8, §Setup): state, collapsible output and, after a
 * failure, "Tentar de novo"/"Continuar mesmo assim". One piece for the Context tab and the timeline
 * (issue #145); each place decides when the output starts open.
 *
 * The output is external text (stdout and stderr of the setup): shown as text, never as HTML.
 */
import type { ThreadSetup } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, Icon, type IconName, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, Show } from "solid-js";

import "./context.css";

export type SetupBlockAction = "rerunSetup" | "skipSetup";

export interface SetupBlockProps {
  readonly setup: ThreadSetup;
  readonly output: string;
  /** The action that runs now (`rerunSetup`/`skipSetup` spin; any other action makes both wait). */
  readonly busy: SetupBlockAction | (string & {}) | undefined;
  readonly onRetry: () => void;
  readonly onSkip: () => void;
  readonly archived: boolean;
  readonly offline: boolean;
  /** The output starts open while the setup runs (the timeline: the output live). Default: only on failure. */
  readonly openWhileRunning?: boolean | undefined;
}

function failureText(t: ReturnType<typeof useI18n>["t"], setup: ThreadSetup): string | undefined {
  switch (setup.failure) {
    case "exit":
      return t("context.setup.failure.exit", { code: setup.exitCode ?? "?" });
    case "timeout":
      return t("context.setup.failure.timeout");
    case "spawn":
      return t("context.setup.failure.spawn");
    case "cancelled":
      return t("context.setup.failure.cancelled");
    case "interrupted":
      return t("context.setup.failure.interrupted");
    default:
      return undefined;
  }
}

export function SetupBlock(props: SetupBlockProps): JSX.Element {
  const i18n = useI18n();
  // Open by default when it failed (the output says why), or while it runs where asked; otherwise
  // folded. The user's choice wins.
  const [chosen, setChosen] = createSignal<boolean | undefined>(undefined);
  const open = () =>
    chosen() ??
    (props.setup.status === "failed" || (props.openWhileRunning === true && props.setup.status === "running"));
  const outputId = `cx-setup-${createUniqueId()}`;
  const status = (): { icon: IconName; text: string; tone: string } => {
    const command = props.setup.command;
    switch (props.setup.status) {
      case "running":
        return { icon: "clock-hour-4", text: i18n.t("context.setup.running", { command }), tone: "" };
      case "succeeded":
        return { icon: "circle-check", text: i18n.t("context.setup.succeeded", { command }), tone: "success" };
      case "failed":
        return { icon: "circle-x", text: i18n.t("context.setup.failed", { command }), tone: "danger" };
      default:
        return { icon: "alert-triangle", text: i18n.t("context.setup.skipped", { command }), tone: "warn" };
    }
  };
  return (
    <>
      <p class={["cx-status", status().tone]}>
        <Show when={props.setup.status === "running"} fallback={<Icon name={status().icon} />}>
          <Spinner />
        </Show>
        <span>{status().text}</span>
      </p>
      <Show when={props.setup.status === "failed" || props.setup.status === "skipped"}>
        <Show when={failureText(i18n.t, props.setup)}>{(text) => <p class="cx-cap">{text()}</p>}</Show>
      </Show>
      <Show when={props.setup.status === "running"}>
        <p class="cx-cap">{i18n.t("context.setup.waiting")}</p>
      </Show>
      <button
        type="button"
        class="cx-link"
        aria-expanded={open() ? "true" : "false"}
        aria-controls={outputId}
        onClick={() => setChosen(!open())}
      >
        <Icon name={open() ? "chevron-down" : "chevron-right"} />
        {open() ? i18n.t("context.setup.hideOutput") : i18n.t("context.setup.showOutput")}
      </button>
      <Show when={open()}>
        <pre id={outputId} class="cx-output">
          {props.output === "" ? i18n.t("context.setup.noOutput") : props.output}
        </pre>
      </Show>
      <Show when={props.setup.status === "failed" && !props.archived}>
        <div class="cx-actions">
          <Button
            size="sm"
            icon="refresh"
            loading={props.busy === "rerunSetup"}
            disabled={props.offline || (props.busy !== undefined && props.busy !== "rerunSetup")}
            onClick={() => props.onRetry()}
          >
            {i18n.t("context.setup.retry")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            loading={props.busy === "skipSetup"}
            disabled={props.offline || (props.busy !== undefined && props.busy !== "skipSetup")}
            onClick={() => props.onSkip()}
          >
            {i18n.t("context.setup.skip")}
          </Button>
        </div>
      </Show>
    </>
  );
}
