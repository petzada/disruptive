/**
 * Footer of the thread, under the composer (screen 01 `.composer-foot`): branch (or "sem worktree"),
 * model, context use (ring from `contextUsage`, amber from 70% and red from 85%), the usage of
 * the last turn (tokens and estimated cost) and, at the end, the "+" of the permissions.
 */
import type { Thread, TurnUsage } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, Show } from "solid-js";

import { contextLevel, contextPercent, modelLabel, totalTokens } from "../lib/thread/format.ts";

export interface ThreadFooterProps {
  readonly thread: Thread | undefined;
  readonly lastUsage: TurnUsage | undefined;
  /** At the right end: the "+" of the permissions (`PermissionMenu`). */
  readonly actions?: JSX.Element;
}

export function ThreadFooter(props: ThreadFooterProps): JSX.Element {
  const i18n = useI18n();
  const percent = createMemo(() => contextPercent(props.thread?.contextUsage));
  const model = createMemo(
    () => modelLabel(props.lastUsage?.model) ?? modelLabel(props.thread?.model) ?? i18n.t("thread.defaultModel"),
  );
  const compact = (value: number) => i18n.format.number(value, { notation: "compact", maximumFractionDigits: 1 });
  const lastTurn = createMemo(() => {
    const usage = props.lastUsage;
    if (usage === undefined) return undefined;
    const tokens = totalTokens(usage);
    const parts = [i18n.t("thread.turnFoot.tokens", { count: tokens, tokens: compact(tokens) })];
    if (usage.costUsd !== undefined) parts.push(i18n.format.currency(usage.costUsd, "USD"));
    return parts.join(" · ");
  });
  return (
    <div class="composer-foot">
      <Show when={props.thread?.workspace}>
        {(workspace) => (
          <Show
            when={
              workspace().kind === "worktree"
                ? (workspace() as Extract<Thread["workspace"], { kind: "worktree" }>)
                : undefined
            }
            fallback={
              <span class="branch" title={workspace().path}>
                <Icon name="folder" />
                <span>{i18n.t("thread.folder")}</span>
              </span>
            }
          >
            {(worktree) => (
              <span class="branch" title={i18n.t("thread.branch")}>
                <Icon name="git-branch" />
                <span>{worktree().branch}</span>
              </span>
            )}
          </Show>
        )}
      </Show>
      <span class="foot-spacer" />
      <Show when={lastTurn()}>
        {(text) => <span class="foot-item">{i18n.t("thread.footer.lastTurn", { usage: text() })}</span>}
      </Show>
      <Show when={percent()}>
        {(value) => (
          <span
            class={["ctx", contextLevel(value())]}
            style={{ "--p": String(value()) }}
            role="img"
            aria-label={i18n.t("thread.footer.context", { percent: value() })}
            title={i18n.t("thread.footer.contextTitle", {
              used: compact(props.thread?.contextUsage?.usedTokens ?? 0),
              window: compact(props.thread?.contextUsage?.windowTokens ?? 0),
            })}
          >
            <span class="ctx-ring" aria-hidden="true" />
            {value()}%
          </span>
        )}
      </Show>
      <span class="foot-item" title={i18n.t("thread.footer.model", { model: model() })}>
        <Icon name="sparkles" /> {model()}
      </span>
      {props.actions}
    </div>
  );
}
