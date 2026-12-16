/**
 * Center pages the sidebar opens: `/new/:projectId` ("Nova thread", `Ctrl+N`: the first message
 * creates the thread with `thread.create` and opens it; with `?issue=<n>` the composer starts with
 * the message of that issue and the thread is made from it, spec m1/07 §Issue vira thread; with `?prompt=<text>`
 * the composer starts with that text, never sent by itself, from "Nova sessão sobre…" of the ⌘K palette, spec M3-08)
 * and `/thread/:threadId` (the conversation, spec m1/03).
 */
import type { Part } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, IconButton, Spinner } from "@disruptive/ui";
import { useLocation, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";

import { DiffView } from "../diff/DiffView.tsx";
import { ReviewButton } from "../diff/ReviewButton.tsx";
import { FilesEditor } from "../files/FilesEditor.tsx";
import { createIssueDraft } from "../issues/issueDraft.tsx";
import { issueParam, newThreadPath } from "../issues/route.ts";
import { useAde } from "../lib/ade/context.ts";
import type { AttachmentApi } from "../lib/composer/attachments.ts";
import { useFilesHub } from "../lib/files/hub.ts";
import { type Failure, failureOf, useProjects } from "../lib/projects/store.ts";
import { settingsPath } from "../settings/sections.ts";
import { Composer } from "../thread/Composer.tsx";
import { ThreadView } from "../thread/ThreadView.tsx";

const FOLDER_OPTION = "folder";
/** Longest `?prompt=` taken into the composer (the palette caps its box well below this). */
const PROMPT_PARAM_MAX = 4000;

export function NewThreadPage(): JSX.Element {
  const i18n = useI18n();
  const ade = useAde();
  const navigate = useNavigate();
  const params = useParams<{ projectId?: string }>();
  const projects = useProjects();
  const project = createMemo(() => {
    const id = params.projectId;
    return id === undefined ? undefined : projects.state.projects[id];
  });
  const [failure, setFailure] = createSignal<Failure | undefined>(undefined);
  const noServer = () => ade.client === undefined;
  // Images of the first message wait apart on the server until `thread.create` takes them (1.4.2).
  const attachmentsFor = (projectId: string): AttachmentApi | undefined => {
    const client = ade.client;
    if (client === undefined) return undefined;
    return {
      upload: (input) => client.run((rpc) => rpc["attachment.upload"]({ projectId, ...input })),
      load: (attachmentId) => client.run((rpc) => rpc["attachment.get"]({ attachmentId })),
    };
  };
  const listCommands = (projectId: string) => {
    const client = ade.client;
    if (client === undefined) return Promise.reject(new Error("no server"));
    return client.run((rpc) => rpc["commands.list"]({ projectId }));
  };
  const searchProject = async (projectId: string, query: string) => {
    const client = ade.client;
    if (client === undefined) return [];
    return client.run((rpc) => rpc["workspace.searchFiles"]({ projectId, query }));
  };
  const location = useLocation();
  const issueNumber = createMemo(() => issueParam(new URLSearchParams(location.search).get("issue") ?? undefined));
  /** `?prompt=` (⌘K "Nova sessão sobre…"): only seeds the composer. */
  const prompt = createMemo(() => {
    const value = new URLSearchParams(location.search).get("prompt");
    return value === null || value.trim() === "" ? undefined : value.slice(0, PROMPT_PARAM_MAX);
  });
  const draft = createIssueDraft({
    projectId: () => project()?.id,
    number: issueNumber,
    load: () => {
      const client = ade.client;
      return client === undefined
        ? undefined
        : (projectId: string, number: number) => client.run((rpc) => rpc["github.getIssue"]({ projectId, number }));
    },
  });
  /** The issue the thread is made from (`issueNumber`/`issueTitle` of `thread.create`). */
  const linked = createMemo(() => (draft.status === "ready" ? draft.issue : undefined));
  const unlink = () => {
    const current = project();
    if (current !== undefined) navigate(newThreadPath(current.id));
  };

  /** The first message creates the thread; "Trabalhar na pasta atual" creates it without a worktree. */
  const create = async (parts: Part[], _delivery: unknown, option?: string): Promise<boolean> => {
    const current = project();
    const client = ade.client;
    if (current === undefined || client === undefined) return false;
    try {
      const issue = linked();
      const thread = await client.run((rpc) =>
        rpc["thread.create"]({
          projectId: current.id,
          parts,
          ...(option === FOLDER_OPTION ? { mode: "folder" as const } : {}),
          ...(issue === undefined ? {} : { issueNumber: issue.number, issueTitle: issue.title }),
        }),
      );
      setFailure(undefined);
      navigate(`/thread/${thread.id}`);
      return true;
    } catch (error) {
      setFailure(failureOf(error));
      return false;
    }
  };

  return (
    <div class="thread-view">
      <div class="scroll">
        <div class="empty">
          <div class="empty-ico">
            <Icon name="square-rounded-plus" />
          </div>
          <h1 class="empty-title">{i18n.t("thread.newTitle")}</h1>
          <Show when={project()} fallback={<p class="empty-text">{i18n.t("thread.newNoProject")}</p>}>
            {(current) => (
              <>
                <p class="empty-text">{i18n.t("thread.newIn", { project: current().name })}</p>
                <p class="empty-text">{i18n.t("thread.newHint")}</p>
              </>
            )}
          </Show>
        </div>
      </div>
      <Show when={project()?.id ?? "none"} keyed>
        {(projectId) => (
          <Composer
            scope={{ newInProject: projectId }}
            search={
              ade.client === undefined || project() === undefined
                ? undefined
                : (query) => searchProject(projectId, query)
            }
            attachments={project() === undefined ? undefined : attachmentsFor(projectId)}
            commands={ade.client === undefined || project() === undefined ? undefined : () => listCommands(projectId)}
            sendOptions={[{ id: FOLDER_OPTION, label: i18n.t("thread.composer.workInFolder"), icon: "folder" }]}
            placeholder={
              noServer()
                ? i18n.t("thread.composer.noServer")
                : project() === undefined
                  ? i18n.t("thread.composer.noProject")
                  : i18n.t("thread.composer.placeholderNew")
            }
            disabled={noServer() || project() === undefined}
            autofocus
            onSend={create}
            initialText={linked()?.message ?? prompt()}
            header={
              <>
                <Show when={draft.status === "loading"}>
                  <div class="issue-link" role="status">
                    <Spinner />
                    <span class="issue-link-text">
                      {i18n.t("issues.composerLoading", { number: draft.number ?? 0 })}
                    </span>
                  </div>
                </Show>
                <Show when={linked()}>
                  {(issue) => (
                    <div class="issue-link" data-issue-link={issue().number}>
                      <Icon name="circle-dot" />
                      <span class="issue-link-text">
                        {i18n.t("issues.chip", { number: issue().number, title: issue().title })}
                      </span>
                      <Show when={issue().state === "closed"}>
                        <span class="notice-text">{i18n.t("issues.closed", { number: issue().number })}</span>
                      </Show>
                      <IconButton size="sm" icon="x" label={i18n.t("issues.unlink")} onClick={unlink} />
                    </div>
                  )}
                </Show>
                <Show when={draft.status === "failed" ? draft.failure : undefined}>
                  {(current) => (
                    <div class="notice danger" role="alert">
                      <Icon name={current().kind === "auth" ? "key" : "alert-circle"} />
                      <span class="notice-text">
                        {i18n.t("issues.issueFailed", { number: draft.number ?? 0 })}{" "}
                        {i18n.t(current().key as TranslationKey, current().vars)}
                      </span>
                      <Show when={current().kind === "auth"}>
                        <Button size="sm" onClick={() => navigate(settingsPath("github"))}>
                          {i18n.t("issues.authAction")}
                        </Button>
                      </Show>
                    </div>
                  )}
                </Show>
                <Show when={failure()}>
                  {(current) => (
                    <div class="notice danger" role="alert">
                      <Icon name="alert-circle" />
                      <span class="notice-text">{i18n.t(current().key as TranslationKey, current().vars)}</span>
                    </div>
                  )}
                </Show>
              </>
            }
          />
        )}
      </Show>
    </div>
  );
}

/**
 * The conversation and, over it, the diff screen (`?review=1`, spec m1/05: "Revisar (N arquivos)" or
 * `Ctrl+Shift+D`) or the Files screen (`?files=1`, spec m1/06: the right panel's tree, `Ctrl+P`, a
 * terminal `path:line` link or "Abrir no editor" of the diff; `open`, `line` and `col` name the file
 * to open and leave the URL once it is open). The conversation stays mounted while they are open, so
 * going back keeps its scroll and its subscription.
 */
function ThreadWithReview(props: { readonly threadId: string }): JSX.Element {
  const [search, setSearch] = useSearchParams<{
    review?: string;
    files?: string;
    open?: string;
    line?: string;
    col?: string;
  }>();
  const hub = useFilesHub();
  const navigate = useNavigate();
  const reviewing = () => search.review === "1";
  const editing = () => search.files === "1" && !reviewing();
  const setReviewing = (open: boolean) => setSearch({ review: open ? "1" : undefined, files: undefined });
  const setEditing = (open: boolean) => setSearch({ files: open ? "1" : undefined, review: undefined });
  const [filterRequest, setFilterRequest] = createSignal(0);

  // A file to open (`?open=`): into the editor of this thread, then out of the URL.
  createEffect(
    () => ({ path: search.open, line: search.line, col: search.col }),
    (request) => {
      if (request.path === undefined || request.path === "" || hub === undefined) return;
      const line = Number(request.line);
      const column = Number(request.col);
      void hub
        .forThread(props.threadId)
        .editor.open(
          request.path,
          Number.isFinite(line) && line > 0
            ? { line, ...(Number.isFinite(column) && column > 0 ? { column } : {}) }
            : undefined,
        );
      queueMicrotask(() => setSearch({ open: undefined, line: undefined, col: undefined }, { replace: true }));
    },
  );

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
    if (mod && event.shiftKey && event.key.toLowerCase() === "d") {
      event.preventDefault();
      setReviewing(!reviewing());
    } else if (mod && !event.shiftKey && event.key.toLowerCase() === "p" && hub !== undefined) {
      event.preventDefault();
      if (!editing()) setEditing(true);
      setFilterRequest((count) => count + 1);
    }
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  // The header keeps its own right-side items (e.g. the waiting chip); reserve room for the floating button.
  let observer: ResizeObserver | undefined;
  const measureEntry = (entry: HTMLDivElement) => {
    if (typeof ResizeObserver === "undefined") return;
    observer = new ResizeObserver(() => {
      entry.parentElement?.style.setProperty("--review-entry-w", `${entry.offsetWidth}px`);
    });
    observer.observe(entry);
  };
  onCleanup(() => observer?.disconnect());

  const openInEditor = (path: string, line?: number) =>
    hub?.open({ threadId: props.threadId, path, ...(line === undefined ? {} : { target: { line } }) });

  return (
    <>
      <div class="thread-page" hidden={reviewing() || editing()}>
        <ThreadView
          threadId={props.threadId}
          onReview={() => setReviewing(true)}
          onNewThread={(projectId) => navigate(newThreadPath(projectId))}
        />
        {/* Until the thread header (M1-03/M1-07) takes the button, it sits at the header's right end. */}
        <div class="thread-review-entry" ref={measureEntry}>
          <ReviewButton threadId={props.threadId} onOpen={() => setReviewing(true)} />
        </div>
      </div>
      <Show when={reviewing()}>
        <DiffView
          threadId={props.threadId}
          onBack={() => setReviewing(false)}
          {...(hub === undefined ? {} : { onOpenFile: openInEditor })}
        />
      </Show>
      <Show when={editing() && hub !== undefined}>
        <FilesEditor
          threadId={props.threadId}
          onBack={() => setEditing(false)}
          onViewDiff={() => setReviewing(true)}
          filterRequest={filterRequest()}
        />
      </Show>
    </>
  );
}

export function ThreadPage(): JSX.Element {
  const params = useParams<{ threadId: string }>();
  // Keyed: another thread is another view (store, subscription and scroll), never a reused one.
  return (
    <Show when={params.threadId} keyed>
      {(threadId) => <ThreadWithReview threadId={threadId} />}
    </Show>
  );
}
