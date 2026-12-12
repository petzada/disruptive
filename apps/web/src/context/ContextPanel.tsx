/**
 * The Context tab of the right panel (screen 01 `.panel`; spec m1/03 §Painel direito, aba Contexto,
 * m1/02 §Setup e §Ciclo de vida, m1/07 §CI e reviews): what the agent is working with and where the
 * thread stands.
 *
 * - Conversation context (bar amber from 70% and red from 85%), model, effort and permission mode.
 * - Environment: project, branch and worktree (copy the path, open in the Explorer when the desktop
 *   provides it), and the files the thread changed (click opens the Files tab, or the review).
 * - Worktree setup: state, collapsible output, "Tentar de novo"/"Continuar mesmo assim".
 * - Source issue and the pull request: state, CI with its checks, reviews, "Corrigir".
 * - Archive (with "Remover mesmo assim" when the worktree is dirty) and the card "PR mergeada; há
 *   mudanças locais" with "Manter"/"Arquivar".
 *
 * Names of checks, reviewers and the setup output are external text: shown as text, never as HTML.
 */
import type { DiffFile, PrCheck, PrReview, Thread, ThreadSetup } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Badge, Button, Checkbox, Dialog, Icon, IconButton, type IconName, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Match, onCleanup, Show, Switch } from "solid-js";

import { ciOf, type PrView, pendingReviewCount, prView } from "../lib/context/state.ts";
import type { ContextController } from "../lib/context/store.ts";
import type { DiffController } from "../lib/diff/store.ts";
import { contextLevel, contextPercent, modelLabel } from "../lib/thread/format.ts";
import "./context.css";

/** Files listed before "Mais N arquivos em Revisar". */
export const FILES_SHOWN = 12;

export interface ContextPanelProps {
  readonly controller: ContextController;
  /** The diff of the thread (files it changed). Absent: the section is left out. */
  readonly files?: DiffController | undefined;
  readonly projectName?: string | undefined;
  /** No server to talk to: the actions are disabled. */
  readonly offline?: boolean | undefined;
  /** "Abrir no Explorer" (desktop). Absent: the button shows "em breve". */
  readonly revealFolder?: ((path: string) => void) | undefined;
  /** A changed file was clicked (relative to the worktree). */
  readonly onOpenFile?: ((path: string) => void) | undefined;
  /** "Mais N arquivos em Revisar": the diff screen. */
  readonly onOpenReview?: (() => void) | undefined;
}

type Worktree = Extract<Thread["workspace"], { kind: "worktree" }>;

const CI_ICON: Record<PrView["checks"], IconName> = {
  pending: "clock-hour-4",
  passing: "circle-check",
  failing: "circle-x",
  none: "minus",
};

const CHECK_ICON: Record<PrCheck["status"], IconName> = {
  pending: "clock-hour-4",
  passed: "circle-check",
  failed: "circle-x",
};

/** Failed first, then pending, then passed; by name inside each. */
const CHECK_ORDER: Record<PrCheck["status"], number> = { failed: 0, pending: 1, passed: 2 };

function Section(props: {
  readonly title: string;
  /** Short text at the right of the title ("124 mil de 200 mil", "6 arquivos"). */
  readonly aside?: string | undefined;
  readonly class?: string | undefined;
  readonly children: JSX.Element;
}): JSX.Element {
  const id = `cx-${createUniqueId()}`;
  return (
    <section class={["cx-section", props.class]} aria-labelledby={id}>
      <div class="cx-title">
        <h3 id={id}>{props.title}</h3>
        <Show when={props.aside}>{(aside) => <span class="cx-aside">{aside()}</span>}</Show>
      </div>
      {props.children}
    </section>
  );
}

/**
 * Context use, with "Compactar agora" (spec m1/04 §Compactação): a ghost button under the bar; while
 * the summary is written, "Compactando…" with a spinner in its place. With a turn running, the server compacts when it
 * ends.
 */
function UsageSection(props: {
  readonly thread: Thread;
  readonly compacting: boolean;
  /** The request is on its way. */
  readonly asking: boolean;
  readonly disabled: boolean;
  readonly onCompact: () => void;
}): JSX.Element {
  const i18n = useI18n();
  const percent = createMemo(() => contextPercent(props.thread.contextUsage));
  // 0% is a value (a fresh or just compacted conversation), not "no data".
  const meter = createMemo(() => {
    const value = percent();
    return value === undefined ? undefined : { value };
  });
  const compact = (value: number) => i18n.format.number(value, { notation: "compact", maximumFractionDigits: 1 });
  const amount = () => {
    const usage = props.thread.contextUsage;
    return usage === undefined
      ? undefined
      : i18n.t("context.usage.amount", { used: compact(usage.usedTokens), window: compact(usage.windowTokens) });
  };
  return (
    <Section title={i18n.t("context.usage.title")} aside={amount()}>
      <Show when={meter()} fallback={<p class="cx-cap">{i18n.t("context.usage.none")}</p>}>
        {(current) => (
          <>
            <div
              class={["cx-meter", contextLevel(current().value)]}
              role="img"
              aria-label={i18n.t("context.usage.label", { percent: current().value })}
            >
              <i style={{ width: `${current().value}%` }} />
            </div>
            <Switch>
              <Match when={contextLevel(current().value) === "danger"}>
                <p class="cx-cap danger">{i18n.t("context.usage.danger")}</p>
              </Match>
              <Match when={contextLevel(current().value) === "warn"}>
                <p class="cx-cap warn">{i18n.t("context.usage.warn")}</p>
              </Match>
            </Switch>
            <Show
              when={!props.compacting}
              fallback={
                <p class="cx-cap cx-inline" role="status">
                  <Spinner />
                  {i18n.t("context.usage.compacting")}
                </p>
              }
            >
              <div class="cx-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  icon="arrows-minimize"
                  title={i18n.t("context.usage.compactHint")}
                  loading={props.asking}
                  disabled={props.disabled || props.thread.status === "archived"}
                  onClick={() => props.onCompact()}
                >
                  {i18n.t("context.usage.compact")}
                </Button>
              </div>
            </Show>
          </>
        )}
      </Show>
    </Section>
  );
}

function AgentSection(props: { readonly thread: Thread }): JSX.Element {
  const i18n = useI18n();
  const model = () => modelLabel(props.thread.model) ?? i18n.t("thread.defaultModel");
  return (
    <Section title={i18n.t("context.agent.title")}>
      <dl class="cx-facts">
        <div>
          <dt>{i18n.t("context.agent.model")}</dt>
          <dd>
            <Icon name="sparkles" />
            <span class="cx-ellipsis" title={props.thread.model}>
              {model()}
            </span>
          </dd>
        </div>
        <Show when={props.thread.effort}>
          {(effort) => (
            <div>
              <dt>{i18n.t("context.agent.effort")}</dt>
              <dd>{effort()}</dd>
            </div>
          )}
        </Show>
        <div>
          <dt>{i18n.t("context.agent.permission")}</dt>
          <dd>
            <Icon name={props.thread.permissionMode === "bypass" ? "shield-off" : "shield-check"} />
            <span>{i18n.t(`thread.permission.${props.thread.permissionMode}` as TranslationKey)}</span>
          </dd>
        </div>
      </dl>
    </Section>
  );
}

function WorkspaceSection(props: {
  readonly thread: Thread;
  readonly projectName: string | undefined;
  readonly revealFolder: ((path: string) => void) | undefined;
}): JSX.Element {
  const i18n = useI18n();
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const worktree = () =>
    props.thread.workspace.kind === "worktree" ? (props.thread.workspace as Worktree) : undefined;
  const copy = () => {
    const path = props.thread.workspace.path;
    void navigator.clipboard?.writeText(path).then(
      () => {
        setCopied(true);
        clearTimeout(timer);
        timer = setTimeout(() => setCopied(false), 2000);
      },
      () => {
        // No clipboard permission: the path is on screen, selectable.
      },
    );
  };
  return (
    <Section title={i18n.t("context.workspace.title")}>
      <dl class="cx-facts">
        <Show when={props.projectName}>
          {(name) => (
            <div>
              <dt>{i18n.t("context.workspace.project")}</dt>
              <dd>
                <Icon name="folder" />
                <span class="cx-ellipsis" title={name()}>
                  {name()}
                </span>
              </dd>
            </div>
          )}
        </Show>
        <div>
          <dt>{i18n.t("context.workspace.branch")}</dt>
          <dd>
            <Show when={worktree()} fallback={<span class="cx-muted">{i18n.t("context.workspace.folder")}</span>}>
              {(tree) => (
                <>
                  <Icon name="git-branch" />
                  <span class="cx-ellipsis mono" title={tree().branch}>
                    {tree().branch}
                  </span>
                </>
              )}
            </Show>
          </dd>
        </div>
      </dl>
      <Show when={worktree()}>
        {(tree) => <p class="cx-cap">{i18n.t("context.workspace.base", { ref: tree().baseRef })}</p>}
      </Show>
      <div class="cx-path">
        <Icon name="folder-open" />
        <span class="cx-ellipsis mono" title={props.thread.workspace.path}>
          {props.thread.workspace.path}
        </span>
        <IconButton
          size="sm"
          icon={copied() ? "check" : "copy"}
          label={copied() ? i18n.t("context.workspace.copied") : i18n.t("context.workspace.copy")}
          onClick={copy}
        />
        <IconButton
          size="sm"
          icon="external-link"
          label={
            props.revealFolder === undefined
              ? i18n.t("context.workspace.revealSoon")
              : i18n.t("context.workspace.reveal")
          }
          disabled={props.revealFolder === undefined}
          onClick={() => props.revealFolder?.(props.thread.workspace.path)}
        />
      </div>
      <span class="visually-hidden" role="status">
        {copied() ? i18n.t("context.workspace.copied") : ""}
      </span>
    </Section>
  );
}

function fileIcon(file: DiffFile): IconName {
  return /\.(c|m)?[jt]sx?$|\.(rs|py|go|java|cs|css|html|json|sql|sh|ps1)$/i.test(file.path) ? "file-code" : "file-text";
}

function FilesSection(props: {
  readonly files: DiffController;
  /** The thread is archived: a list that can no longer be read means the worktree went with it. */
  readonly archived: boolean;
  readonly onOpenFile: ((path: string) => void) | undefined;
  readonly onOpenReview: (() => void) | undefined;
}): JSX.Element {
  const i18n = useI18n();
  const state = () => props.files.state;
  const shown = createMemo(() => state().files.slice(0, FILES_SHOWN));
  const hidden = () => Math.max(0, state().files.length - FILES_SHOWN);
  const unreadable = () =>
    state().status === "error" || state().status === "notFound" || props.files.failure() !== undefined;
  return (
    <Section
      title={i18n.t("context.files.title")}
      aside={
        state().files.length > 0 && !(props.archived && unreadable())
          ? i18n.t("context.files.count", { count: state().files.length })
          : undefined
      }
    >
      <Switch>
        <Match when={state().status === "loading"}>
          <div class="cx-skel" aria-hidden="true" />
        </Match>
        <Match when={props.archived && unreadable()}>
          <p class="cx-cap">{i18n.t("context.files.archived")}</p>
        </Match>
        <Match when={state().status === "error" || state().status === "notFound"}>
          <p class="cx-cap">{i18n.t("context.files.failed")}</p>
        </Match>
        <Match when={state().files.length === 0}>
          <p class="cx-cap">{i18n.t("context.files.none")}</p>
        </Match>
        <Match when={state().files.length > 0}>
          <ul class="cx-files">
            <For each={shown()}>
              {(file) => (
                <li>
                  <button
                    type="button"
                    class="cx-file"
                    title={file.path}
                    aria-label={i18n.t("context.files.open", { path: file.path })}
                    disabled={props.onOpenFile === undefined}
                    onClick={() => props.onOpenFile?.(file.path)}
                  >
                    <Icon name={fileIcon(file)} />
                    <span class="cx-ellipsis">{file.path}</span>
                    <Switch>
                      <Match when={file.status === "A"}>
                        <Badge tone="success">{i18n.t("context.files.added")}</Badge>
                      </Match>
                      <Match when={file.status === "D"}>
                        <Badge tone="danger">{i18n.t("context.files.deleted")}</Badge>
                      </Match>
                      <Match when={file.status === "R"}>
                        <Badge>{i18n.t("context.files.renamed")}</Badge>
                      </Match>
                    </Switch>
                    <span class="cx-delta">
                      <Show when={file.additions > 0}>
                        <span class="add">+{file.additions}</span>
                      </Show>
                      <Show when={file.deletions > 0}>
                        <span class="del">−{file.deletions}</span>
                      </Show>
                    </span>
                  </button>
                </li>
              )}
            </For>
          </ul>
          <Show when={hidden() > 0}>
            <button type="button" class="cx-link" onClick={() => props.onOpenReview?.()}>
              {i18n.t("context.files.more", { count: hidden() })}
            </button>
          </Show>
        </Match>
      </Switch>
    </Section>
  );
}

function setupFailureText(t: ReturnType<typeof useI18n>["t"], setup: ThreadSetup): string | undefined {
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

function SetupSection(props: {
  readonly setup: ThreadSetup;
  readonly output: string;
  readonly controller: ContextController;
  readonly archived: boolean;
  readonly offline: boolean;
}): JSX.Element {
  const i18n = useI18n();
  // Open by default when it failed (the output says why); otherwise folded. The user's choice wins.
  const [chosen, setChosen] = createSignal<boolean | undefined>(undefined);
  const open = () => chosen() ?? props.setup.status === "failed";
  const outputId = `cx-setup-${createUniqueId()}`;
  const busy = () => props.controller.pending();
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
    <Section title={i18n.t("context.setup.title")}>
      <p class={["cx-status", status().tone]}>
        <Show when={props.setup.status === "running"} fallback={<Icon name={status().icon} />}>
          <Spinner />
        </Show>
        <span>{status().text}</span>
      </p>
      <Show when={props.setup.status === "failed" || props.setup.status === "skipped"}>
        <Show when={setupFailureText(i18n.t, props.setup)}>{(text) => <p class="cx-cap">{text()}</p>}</Show>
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
            loading={busy() === "rerunSetup"}
            disabled={props.offline || (busy() !== undefined && busy() !== "rerunSetup")}
            onClick={() => void props.controller.rerunSetup()}
          >
            {i18n.t("context.setup.retry")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            loading={busy() === "skipSetup"}
            disabled={props.offline || (busy() !== undefined && busy() !== "skipSetup")}
            onClick={() => void props.controller.skipSetup()}
          >
            {i18n.t("context.setup.skip")}
          </Button>
        </div>
      </Show>
    </Section>
  );
}

function sortChecks(checks: ReadonlyArray<PrCheck>): PrCheck[] {
  return [...checks].sort((a, b) => CHECK_ORDER[a.status] - CHECK_ORDER[b.status] || a.name.localeCompare(b.name));
}

function PrSection(props: {
  readonly pr: PrView;
  readonly controller: ContextController;
  readonly archived: boolean;
  readonly offline: boolean;
}): JSX.Element {
  const i18n = useI18n();
  const state = () => props.controller.state;
  const status = () => props.pr.status;
  const checks = createMemo(() => sortChecks(status()?.checkList ?? []));
  const reviews = createMemo(() => (status()?.reviews ?? []).filter((review) => review.state !== "pending"));
  const pending = () => pendingReviewCount(status());
  const ci = () => ciOf(props.pr);
  const canFix = () => props.pr.state === "open" && status()?.canFix === true && !props.archived;
  const stateLabel = (): { text: string; tone: "neutral" | "success" | "danger" | "warn" } => {
    if (props.pr.state === "merged") return { text: i18n.t("context.pr.state.merged"), tone: "success" };
    if (props.pr.state === "closed") return { text: i18n.t("context.pr.state.closed"), tone: "danger" };
    if (props.pr.draft) return { text: i18n.t("context.pr.state.draft"), tone: "neutral" };
    return { text: i18n.t("context.pr.state.open"), tone: "neutral" };
  };
  const reviewText = (review: PrReview) => i18n.t(`context.pr.review.${review.state}` as TranslationKey);
  return (
    <Section title={i18n.t("context.pr.title")}>
      <div class="cx-pr-head">
        <Icon name="git-pull-request" />
        <a
          class="cx-pr-link"
          href={props.pr.url}
          target="_blank"
          rel="noreferrer noopener"
          aria-label={i18n.t("context.pr.openOnGitHub", { number: props.pr.number })}
        >
          {i18n.t("context.pr.link", { number: props.pr.number })}
          <Icon name="external-link" />
        </a>
        <Badge tone={stateLabel().tone}>{stateLabel().text}</Badge>
      </div>
      <Show when={ci()}>
        {(level) => (
          <p class={["cx-status", level() === "failing" ? "danger" : level() === "passing" ? "success" : ""]}>
            <Show when={level() === "pending"} fallback={<Icon name={CI_ICON[level()]} />}>
              <Spinner />
            </Show>
            <span>{i18n.t(`context.pr.ci.${level()}` as TranslationKey)}</span>
          </p>
        )}
      </Show>
      <Show when={props.pr.state === "merged"}>
        <p class="cx-cap">{i18n.t("context.pr.mergedNote")}</p>
      </Show>

      <Switch>
        <Match when={status() === undefined && state().prLoad === "loading"}>
          <p class="cx-cap cx-inline">
            <Spinner />
            {i18n.t("context.pr.loading")}
          </p>
        </Match>
        <Match when={state().prLoad === "error"}>
          <div class="cx-notice" role="alert">
            <Icon name="alert-circle" />
            <span>
              {i18n.t("context.pr.failed")}{" "}
              <Show when={state().prFailure}>
                {(failure) => i18n.t(failure().key as TranslationKey, failure().vars)}
              </Show>
            </span>
            <Button size="sm" variant="ghost" disabled={props.offline} onClick={() => void props.controller.loadPr()}>
              {i18n.t("context.retry")}
            </Button>
          </div>
        </Match>
      </Switch>

      <Show when={checks().length > 0}>
        <h4 class="cx-subtitle">{i18n.t("context.pr.checks")}</h4>
        <ul class="cx-checks">
          <For each={checks()}>
            {(check) => (
              <li class={["cx-check", check.status]}>
                <Icon name={CHECK_ICON[check.status]} />
                <Show when={check.url} fallback={<span class="cx-ellipsis">{check.name}</span>}>
                  {(url) => (
                    <a class="cx-ellipsis" href={url()} target="_blank" rel="noreferrer noopener" title={check.name}>
                      {check.name}
                    </a>
                  )}
                </Show>
                <span class="cx-check-state">{i18n.t(`context.pr.check.${check.status}` as TranslationKey)}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={reviews().length > 0}>
        <h4 class="cx-subtitle">{i18n.t("context.pr.reviews")}</h4>
        <ul class="cx-reviews">
          <For each={reviews()}>
            {(review) => (
              <li class={["cx-review", review.state]}>
                <Icon name="user" />
                <span class="cx-ellipsis" title={review.author}>
                  {review.author}
                </span>
                <span class="cx-check-state">{reviewText(review)}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={pending() > 0 && props.pr.state === "open"}>
        <p class="cx-cap">{i18n.t("context.pr.pending", { count: pending() })}</p>
      </Show>

      <Show when={canFix()}>
        <div class="cx-actions">
          <Button
            size="sm"
            variant="primary"
            icon="sparkles"
            title={i18n.t("context.pr.fixHint")}
            loading={props.controller.pending() === "fix"}
            disabled={
              props.offline || (props.controller.pending() !== undefined && props.controller.pending() !== "fix")
            }
            onClick={() => void props.controller.fixFailures()}
          >
            {i18n.t("context.pr.fix")}
          </Button>
        </div>
      </Show>
      <p class="cx-cap" role="status">
        <Switch>
          <Match when={props.controller.fixResult() === "sent"}>{i18n.t("context.pr.fixSent")}</Match>
          <Match when={props.controller.fixResult() === "nothing"}>{i18n.t("context.pr.fixNothing")}</Match>
        </Switch>
      </p>
      <Show when={status()?.checkedAt}>
        {(at) => (
          <p class="cx-cap">{i18n.t("context.pr.checkedAt", { time: i18n.format.relativeTime(Date.parse(at())) })}</p>
        )}
      </Show>
    </Section>
  );
}

/** "Arquivar" and the merged card share this flow: archive → dirty worktree → "Remover mesmo assim". */
function useArchiveFlow(controller: ContextController) {
  const [dialog, setDialog] = createSignal<"none" | "archive" | "dirty">("none");
  const [removeWorktree, setRemoveWorktree] = createSignal(true);
  const archive = async (remove: boolean, force = false) => {
    const outcome = await controller.archive({ removeWorktree: remove, force });
    if (outcome === "dirty") setDialog("dirty");
    else if (outcome === "archived") setDialog("none");
    else setDialog("none");
  };
  return { dialog, setDialog, removeWorktree, setRemoveWorktree, archive };
}

export function ContextPanel(props: ContextPanelProps): JSX.Element {
  const i18n = useI18n();
  const state = () => props.controller.state;
  const thread = () => state().thread;
  const offline = () => props.offline === true;
  const archived = () => thread()?.status === "archived";
  const pr = createMemo(() => prView(thread(), state().pr));
  const flow = useArchiveFlow(props.controller);
  const pending = () => props.controller.pending();
  const branch = () => {
    const workspace = thread()?.workspace;
    return workspace?.kind === "worktree" ? workspace.branch : "";
  };
  const setupFirst = () => {
    const status = thread()?.setup?.status;
    return status === "running" || status === "failed";
  };
  const setupSection = () => (
    <Show when={thread()?.setup}>
      {(setup) => (
        <SetupSection
          setup={setup()}
          output={state().setupOutput}
          controller={props.controller}
          archived={archived()}
          offline={offline()}
        />
      )}
    </Show>
  );

  return (
    <div class="cx-panel">
      <Switch>
        <Match when={state().status === "loading"}>
          <div class="cx-loading" role="status" aria-label={i18n.t("context.loading")}>
            <div class="cx-skel" />
            <div class="cx-skel short" />
            <div class="cx-skel" />
          </div>
        </Match>
        <Match when={state().status === "notFound"}>
          <p class="cx-cap">{i18n.t("context.notFound")}</p>
        </Match>
        <Match when={state().status === "error"}>
          <div class="cx-notice" role="alert">
            <Icon name="alert-circle" />
            <span>{i18n.t("context.loadFailed")}</span>
            <Button size="sm" variant="ghost" disabled={offline()} onClick={() => void props.controller.load()}>
              {i18n.t("context.retry")}
            </Button>
          </div>
        </Match>
        <Match when={thread()}>
          {(current) => (
            <>
              <Show when={props.controller.failure()}>
                {(failure) => (
                  <div class="cx-notice danger" role="alert">
                    <Icon name="alert-circle" />
                    <span>{i18n.t(failure().key as TranslationKey, failure().vars)}</span>
                    <IconButton
                      size="sm"
                      icon="x"
                      label={i18n.t("ui.close")}
                      onClick={props.controller.dismissFailure}
                    />
                  </div>
                )}
              </Show>

              <Show when={current().cleanup === "notified" && !archived()}>
                <section class="cx-card warn" aria-labelledby="cx-merged-title">
                  <div class="cx-card-head">
                    <Icon name="alert-triangle" />
                    <h3 id="cx-merged-title">{i18n.t("context.merged.title")}</h3>
                  </div>
                  <p>{i18n.t("context.merged.text", { number: pr()?.number ?? current().pr?.number ?? 0 })}</p>
                  <div class="cx-actions">
                    <Button
                      size="sm"
                      loading={pending() === "keep"}
                      disabled={offline() || (pending() !== undefined && pending() !== "keep")}
                      onClick={() => void props.controller.keepWorktree()}
                    >
                      {i18n.t("context.merged.keep")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="archive"
                      loading={pending() === "archive" && flow.dialog() === "none"}
                      disabled={offline() || (pending() !== undefined && pending() !== "archive")}
                      onClick={() => void flow.archive(true)}
                    >
                      {i18n.t("context.merged.archive")}
                    </Button>
                  </div>
                </section>
              </Show>

              <Show when={setupFirst()}>{setupSection()}</Show>
              <UsageSection
                thread={current()}
                compacting={props.controller.state.compacting}
                asking={pending() === "compact"}
                disabled={offline() || (pending() !== undefined && pending() !== "compact")}
                onCompact={() => void props.controller.compact()}
              />
              <AgentSection thread={current()} />
              <Show when={pr()}>
                {(view) => (
                  <PrSection pr={view()} controller={props.controller} archived={archived()} offline={offline()} />
                )}
              </Show>
              <Show when={current().issue}>
                {(issue) => (
                  <Section title={i18n.t("context.issue.title")}>
                    <a
                      class="cx-issue"
                      href={issue().url}
                      target="_blank"
                      rel="noreferrer noopener"
                      title={issue().title}
                    >
                      <Icon name="circle-dot" />
                      <span class="cx-ellipsis">
                        {i18n.t("context.issue.link", { number: issue().number, title: issue().title })}
                      </span>
                      <Icon name="external-link" />
                    </a>
                  </Section>
                )}
              </Show>
              <WorkspaceSection thread={current()} projectName={props.projectName} revealFolder={props.revealFolder} />
              <Show when={props.files}>
                {(files) => (
                  <FilesSection
                    files={files()}
                    archived={archived()}
                    onOpenFile={props.onOpenFile}
                    onOpenReview={props.onOpenReview}
                  />
                )}
              </Show>
              <Show when={!setupFirst()}>{setupSection()}</Show>

              <Section title={i18n.t("context.actions.title")}>
                <Show
                  when={!archived()}
                  fallback={
                    <p class="cx-status">
                      <Icon name="archive" />
                      <span>{i18n.t("context.actions.archived")}</span>
                    </p>
                  }
                >
                  <div class="cx-actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="archive"
                      disabled={offline() || pending() !== undefined}
                      onClick={() => {
                        flow.setRemoveWorktree(current().workspace.kind === "worktree");
                        flow.setDialog("archive");
                      }}
                    >
                      {i18n.t("context.actions.archive")}
                    </Button>
                  </div>
                </Show>
              </Section>

              <Dialog
                open={flow.dialog() === "archive"}
                onOpenChange={(open) => {
                  if (!open) flow.setDialog("none");
                }}
                dismissible={pending() === undefined}
                title={i18n.t("context.archive.title")}
                description={i18n.t("context.archive.description")}
                actions={
                  <>
                    <Button variant="ghost" disabled={pending() !== undefined} onClick={() => flow.setDialog("none")}>
                      {i18n.t("context.archive.cancel")}
                    </Button>
                    <Button
                      variant="primary"
                      icon="archive"
                      loading={pending() === "archive"}
                      onClick={() => void flow.archive(flow.removeWorktree())}
                    >
                      {i18n.t("context.archive.confirm")}
                    </Button>
                  </>
                }
              >
                <Show when={current().workspace.kind === "worktree"}>
                  <Checkbox
                    checked={flow.removeWorktree()}
                    onChange={flow.setRemoveWorktree}
                    label={i18n.t("context.archive.removeWorktree", { branch: branch() })}
                  />
                </Show>
              </Dialog>

              <Dialog
                open={flow.dialog() === "dirty"}
                onOpenChange={(open) => {
                  if (!open) flow.setDialog("none");
                }}
                dismissible={pending() === undefined}
                title={i18n.t("context.dirty.title")}
                description={i18n.t("context.dirty.description", { branch: branch() })}
                actions={
                  <>
                    <Button variant="ghost" disabled={pending() !== undefined} onClick={() => flow.setDialog("none")}>
                      {i18n.t("context.archive.cancel")}
                    </Button>
                    <Button
                      variant="danger"
                      icon="trash"
                      loading={pending() === "archive"}
                      onClick={() => void flow.archive(true, true)}
                    >
                      {i18n.t("context.dirty.force")}
                    </Button>
                  </>
                }
              />
            </>
          )}
        </Match>
      </Switch>
    </div>
  );
}
