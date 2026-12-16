/**
 * "Revisar mudanças" (spec m1/05, screen 11, ADR 0003 §Layout: the diff is its own screen in the
 * center, with "← Voltar à conversa"). File list on the left, the diff of every file on the right.
 *
 * - Base: everything the thread changed (`merge-base`, the default) or only what is not committed
 *   (`head`). Unified or side by side and wrapping long lines are saved preferences.
 * - Reloads by itself on `git.changed` and at the end of each turn (see `lib/diff/store.ts`).
 * - Comments: select lines, "Comentar", and "Enviar comentários ao agente" sends them all as one
 *   message to the thread queue.
 * - Keyboard: J/K next and previous file, O opens or closes it, V marks it as seen, C comments the
 *   selected lines, Esc goes back to the conversation.
 *
 * "Commit e PR" is the flow of M1-07 (thread header); the screen takes it as `shipAction`.
 */
import type { Thread } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Dialog, Icon, IconButton, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createStore, For, Match, onCleanup, Show, Switch } from "solid-js";
import { useAde } from "../lib/ade/context.ts";
import { followEvents } from "../lib/ade/events.ts";
import { commentLabels } from "../lib/diff/comments.ts";
import { readDiffPrefs, writeDiffPrefs } from "../lib/diff/prefs.ts";
import { type Review, readOrigin } from "../lib/diff/prReview.ts";
import { adeDiffApi, createDiffController } from "../lib/diff/store.ts";
import { stepFile, treeOrder } from "../lib/diff/tree.ts";
import { browserStore } from "../lib/prefs/storage.ts";
import { useProjects } from "../lib/projects/store.ts";
import { type DiffScreen, DiffScreenContext, type DiffUiState } from "./context.ts";
import { FileSection } from "./FileSection.tsx";
import { FileTree } from "./FileTree.tsx";
import { PrReviewBar } from "./PrReviewBar.tsx";
import "./diff.css";

export interface DiffViewProps {
  readonly threadId: string;
  /** "← Voltar à conversa" and Esc. */
  readonly onBack: () => void;
  /** The "Commit e PR" button of M1-07, when there is one. */
  readonly shipAction?: JSX.Element;
  /** "Abrir no editor" of a file (the Files screen, 1.6.3), at a line of the new version. */
  readonly onOpenFile?: (path: string, line?: number) => void;
}

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT");

export function DiffView(props: DiffViewProps): JSX.Element {
  const origin = readOrigin(props.threadId);
  const [github, setGithub] = createSignal(
    origin !== undefined || new URLSearchParams(window.location.hash.split("?")[1]).get("pr") === "1",
  );
  return (
    <Show when={github()} fallback={<DiffScreenView {...props} github={false} switchMode={() => setGithub(true)} />}>
      <DiffScreenView {...props} github switchMode={() => setGithub(false)} />
    </Show>
  );
}
function DiffScreenView(props: DiffViewProps & { github: boolean; switchMode: () => void }): JSX.Element {
  const i18n = useI18n();
  const ade = useAde();
  const projects = useProjects();
  const storage = browserStore();
  const client = ade.client;
  const [review, setReview] = createSignal<Review>();
  const api = client && adeDiffApi(client);
  let latestRequest = 0;
  const controller = createDiffController(
    client && api && props.github
      ? {
          ...api,
          get: async ({ path }) => {
            let data = review();
            if (!path || !data) {
              const request = ++latestRequest;
              data = await client.run((rpc) => rpc["pr.getReview"]({ threadId: props.threadId }));
              if (request === latestRequest) setReview(data);
            }
            return {
              base: "merge-base",
              reviewHeadSha: data.pr.headSha,
              baseRef: data.pr.baseBranch,
              files: data.files,
            };
          },
        }
      : api,
    props.github ? `github:${props.threadId}` : props.threadId,
    { storage },
  );
  const state = controller.state;

  if (client !== undefined) {
    const follower = followEvents(client, {
      resyncOnReconnect: true,
      resync: controller.load,
      onEvent: (event) => {
        if (!props.github) return controller.handleEvent(event);
        const payload = event.payload;
        if (
          event.type === "pr.updated" &&
          typeof payload === "object" &&
          payload &&
          "threadId" in payload &&
          payload.threadId === props.threadId
        )
          void controller.load();
      },
    });
    onCleanup(() => follower.stop());
  } else {
    void controller.load();
  }
  onCleanup(controller.dispose);

  const prefs = readDiffPrefs(storage);
  const [ui, setUi] = createStore<DiffUiState>({
    selected: undefined,
    collapsedFolders: [],
    collapsedFiles: {},
    layout: prefs.layout,
    wrap: prefs.wrap,
    selection: undefined,
    composing: false,
    discarding: undefined,
    announcement: "",
  });

  const thread = createMemo<Thread | undefined>(() => {
    for (const list of Object.values(projects.state.threads)) {
      const found = list.find((item) => item.id === props.threadId);
      if (found !== undefined) return found;
    }
    return undefined;
  });
  const ordered = createMemo(() => treeOrder(state.files));
  const order = createMemo(() => ordered().map((file) => file.path));
  const totals = createMemo(() =>
    state.files.reduce(
      (sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }),
      { additions: 0, deletions: 0 },
    ),
  );

  const sections = new Map<string, HTMLElement>();
  const screen: DiffScreen = {
    controller,
    ui,
    setUi,
    isCollapsed: (path) => ui.collapsedFiles[path] ?? state.seen[path] !== undefined,
    toggleCollapsed: (path) => {
      const collapsed = ui.collapsedFiles[path] ?? state.seen[path] !== undefined;
      setUi((draft) => {
        draft.collapsedFiles[path] = !collapsed;
      });
    },
    revealFile: (path) => {
      setUi((draft) => {
        draft.selected = path;
      });
      controller.clearChanged(path);
      const element = sections.get(path);
      element?.scrollIntoView({ block: "start" });
      element?.querySelector<HTMLElement>(".dfile-toggle")?.focus({ preventScroll: true });
    },
    registerSection: (path, element) => {
      if (element === undefined) sections.delete(path);
      else sections.set(path, element);
    },
    openFile: props.onOpenFile,
    openComposer: () => {
      if (ui.selection === undefined) return;
      setUi((draft) => {
        draft.composing = true;
      });
    },
  };

  const setPrefs = (update: (draft: DiffUiState) => void) => {
    setUi(update);
    writeDiffPrefs(storage, { layout: ui.layout, wrap: ui.wrap });
  };

  // Screen shortcuts (the lists handle their own arrows first).
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (isTyping(event.target) || ui.discarding !== undefined) return;
    if (document.querySelector("[role='menu'],[role='dialog'],[role='alertdialog'],dialog[open]") !== null) return;
    const selected = ui.selected ?? order()[0];
    switch (event.key) {
      case "J":
      case "K":
      case "j":
      case "k": {
        const next = stepFile(order(), ui.selected, event.key.toLowerCase() === "j" ? 1 : -1);
        if (next !== undefined) screen.revealFile(next);
        break;
      }
      case "o":
        if (selected !== undefined) screen.toggleCollapsed(selected);
        break;
      case "v":
        if (selected !== undefined) controller.toggleSeen(selected);
        break;
      case "c":
        if (ui.selection === undefined) return;
        screen.openComposer();
        break;
      case "Escape":
        if (ui.composing || ui.selection !== undefined) {
          setUi((draft) => {
            draft.composing = false;
            draft.selection = undefined;
          });
        } else props.onBack();
        break;
      default:
        return;
    }
    event.preventDefault();
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  const [sending, setSending] = createSignal(false);
  const sendComments = async () => {
    setSending(true);
    try {
      if (await controller.sendComments(commentLabels(i18n))) {
        setUi((draft) => {
          draft.announcement = i18n.t("diff.draft.sent");
        });
      }
    } finally {
      setSending(false);
    }
  };

  const [discardBusy, setDiscardBusy] = createSignal(false);
  const discardFile = createMemo(() => state.files.find((file) => file.path === ui.discarding));
  const confirmDiscard = async () => {
    const path = ui.discarding;
    if (path === undefined) return;
    setDiscardBusy(true);
    try {
      await controller.discard(path);
    } finally {
      setDiscardBusy(false);
      setUi((draft) => {
        draft.discarding = undefined;
      });
    }
  };

  const subtitle = () => {
    const parts = [thread()?.title, i18n.t("diff.files", { count: state.files.length })].filter(
      (part): part is string => part !== undefined && part !== "",
    );
    return parts.join(" · ");
  };
  const branch = createMemo(() => {
    const pr = review()?.pr;
    if (pr) return { branch: pr.branch, base: pr.baseBranch };
    const workspace = thread()?.workspace;
    if (workspace?.kind !== "worktree" || !("branch" in workspace)) return undefined;
    return { branch: workspace.branch, base: state.baseRef ?? workspace.baseRef ?? "" };
  });

  return (
    <DiffScreenContext value={screen}>
      <div class="thread-view diff-view">
        <header class="thread-head">
          <IconButton size="sm" icon="arrow-left" label={i18n.t("diff.back")} onClick={() => props.onBack()} />
          <div class="diff-titles">
            <h1 class="diff-title">{props.github ? i18n.t("prReview.title") : i18n.t("diff.title")}</h1>
            <span class="cap ellipsis">
              {subtitle()}
              <Show when={state.files.length > 0}>
                {" · "}
                <span class="add">+{totals().additions}</span> <span class="del">−{totals().deletions}</span>
              </Show>
            </span>
          </div>
          <Show when={branch()}>
            {(current) => (
              <span class="chip">
                <Icon name="git-branch" />
                <span>{i18n.t("diff.branch", { branch: current().branch, base: current().base })}</span>
              </span>
            )}
          </Show>
          <span class="diff-head-spacer" />
          <Show when={state.refreshing}>
            <Spinner label={i18n.t("diff.refreshing")} />
          </Show>
          <Show when={props.github || thread()?.pr}>
            <Button size="sm" variant="ghost" onClick={props.switchMode}>
              {i18n.t(props.github ? "diff.title" : "prReview.title")}
            </Button>
          </Show>
          <Show when={!props.github}>
            <Button
              variant="secondary"
              size="sm"
              icon="message"
              disabled={state.comments.length === 0}
              loading={sending()}
              onClick={() => void sendComments()}
            >
              {i18n.t("diff.draft.send")}
              <Show when={state.comments.length > 0}>
                <span class="badge">{state.comments.length}</span>
              </Show>
            </Button>
            {props.shipAction}
          </Show>
        </header>
        <div class="visually-hidden" role="status" aria-live="polite">
          {ui.announcement}
        </div>
        <Switch>
          <Match when={state.status === "loading"}>
            <div class="scroll">
              <div class="empty">
                <Spinner label={i18n.t("diff.loading")} />
              </div>
            </div>
          </Match>
          <Match when={state.status === "notFound"}>
            <div class="scroll">
              <div class="empty">
                <p class="empty-text">{i18n.t("diff.notFound")}</p>
              </div>
            </div>
          </Match>
          <Match when={state.status === "error"}>
            <div class="scroll">
              <div class="empty">
                <div class="empty-ico">
                  <Icon name="alert-circle" />
                </div>
                <h2 class="empty-title">{i18n.t("diff.loadFailed")}</h2>
                <p class="empty-text">
                  {client === undefined ? i18n.t("diff.noServer") : i18n.t("diff.loadFailedText")}
                </p>
                <Show when={client !== undefined}>
                  <p>
                    <Button icon="refresh" onClick={() => void controller.load()}>
                      {i18n.t("diff.retry")}
                    </Button>
                  </p>
                </Show>
              </div>
            </div>
          </Match>
          <Match when={state.status === "ready"}>
            <div class="review">
              <FileTree />
              <section class="rv-main" aria-label={i18n.t("diff.diffLabel")}>
                <Show when={review()}>
                  {(data) => <PrReviewBar review={data()} threadId={props.threadId} controller={controller} />}
                </Show>
                <div class="rv-bar" role="toolbar" aria-label={i18n.t("diff.title")}>
                  <Show when={!props.github}>
                    <fieldset class="seg">
                      <legend class="visually-hidden">{i18n.t("diff.base.label")}</legend>
                      <Button
                        variant="ghost"
                        size="sm"
                        pressed={state.base === "merge-base"}
                        onClick={() => void controller.setBase("merge-base")}
                      >
                        {i18n.t("diff.base.mergeBase")}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        pressed={state.base === "head"}
                        onClick={() => void controller.setBase("head")}
                      >
                        {i18n.t("diff.base.head")}
                      </Button>
                    </fieldset>
                  </Show>
                  <span class="rv-bar-spacer" />
                  <fieldset class="seg">
                    <legend class="visually-hidden">{i18n.t("diff.layout.label")}</legend>
                    <Button
                      variant="ghost"
                      size="sm"
                      pressed={ui.layout === "unified"}
                      onClick={() =>
                        setPrefs((draft) => {
                          draft.layout = "unified";
                        })
                      }
                    >
                      {i18n.t("diff.layout.unified")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      pressed={ui.layout === "split"}
                      onClick={() =>
                        setPrefs((draft) => {
                          draft.layout = "split";
                        })
                      }
                    >
                      {i18n.t("diff.layout.split")}
                    </Button>
                  </fieldset>
                  <Button
                    variant="ghost"
                    size="sm"
                    pressed={ui.wrap}
                    onClick={() =>
                      setPrefs((draft) => {
                        draft.wrap = !draft.wrap;
                      })
                    }
                  >
                    {i18n.t("diff.wrap")}
                  </Button>
                </div>
                <Show when={controller.failure()}>
                  {(failure) => (
                    <div class="notice danger" role="alert">
                      <Icon name="alert-circle" />
                      <span class="notice-text">{i18n.t(failure().key as TranslationKey, failure().vars)}</span>
                      <IconButton size="sm" icon="x" label={i18n.t("ui.close")} onClick={controller.dismissFailure} />
                    </div>
                  )}
                </Show>
                <Show
                  when={state.files.length > 0}
                  fallback={
                    <div class="empty">
                      <div class="empty-ico">
                        <Icon name="git-compare" />
                      </div>
                      <h2 class="empty-title">{i18n.t("diff.empty.title")}</h2>
                      <p class="empty-text">
                        {state.base === "head" ? i18n.t("diff.empty.textHead") : i18n.t("diff.empty.text")}
                      </p>
                      <p>
                        <Button onClick={() => props.onBack()}>{i18n.t("diff.empty.back")}</Button>
                      </p>
                    </div>
                  }
                >
                  <For each={ordered()} keyed={(file) => file.path}>
                    {(file) => (
                      <FileSection file={file()} threads={review()?.threads.filter((t) => t.path === file().path)} />
                    )}
                  </For>
                </Show>
              </section>
            </div>
          </Match>
        </Switch>
        <Dialog
          open={ui.discarding !== undefined}
          onOpenChange={(open) => {
            if (!open && !discardBusy())
              setUi((draft) => {
                draft.discarding = undefined;
              });
          }}
          dismissible={!discardBusy()}
          title={i18n.t("diff.discardDialog.title", { path: ui.discarding ?? "" })}
          description={
            discardFile()?.status === "A" ? i18n.t("diff.discardDialog.textNew") : i18n.t("diff.discardDialog.text")
          }
          actions={
            <>
              <Button
                variant="ghost"
                disabled={discardBusy()}
                onClick={() =>
                  setUi((draft) => {
                    draft.discarding = undefined;
                  })
                }
              >
                {i18n.t("diff.discardDialog.cancel")}
              </Button>
              <Button variant="danger" loading={discardBusy()} onClick={() => void confirmDiscard()}>
                {i18n.t("diff.discardDialog.confirm")}
              </Button>
            </>
          }
        />
      </div>
    </DiffScreenContext>
  );
}
