/**
 * Center pages the sidebar opens: `/new/:projectId` ("Nova thread", `Ctrl+N`: the first message
 * creates the thread with `thread.create` and opens it; with `?issue=<n>` the composer starts with
 * the message of that issue and the thread is made from it, spec m1/07 §Issue vira thread) and `/thread/:threadId` (the conversation,
 * spec m1/03).
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, IconButton, Spinner } from "@disruptive/ui";
import { useLocation, useNavigate, useParams } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";

import { createIssueDraft, threadCreateInput } from "../issues/issueDraft.tsx";
import { issueParam, newThreadPath } from "../issues/route.ts";
import { useAde } from "../lib/ade/context.ts";
import { type Failure, failureOf, useProjects } from "../lib/projects/store.ts";
import { MiniComposer } from "../thread/MiniComposer.tsx";
import { ThreadView } from "../thread/ThreadView.tsx";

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
  const location = useLocation();
  const issueNumber = createMemo(() => issueParam(new URLSearchParams(location.search).get("issue") ?? undefined));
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

  const create = async (text: string): Promise<boolean> => {
    const current = project();
    const client = ade.client;
    if (current === undefined || client === undefined) return false;
    try {
      const issue = linked();
      const thread = await client.run((rpc) => rpc["thread.create"](threadCreateInput(current.id, text, issue)));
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
      <MiniComposer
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
        initialText={linked()?.message}
        header={
          <>
            <Show when={draft.status === "loading"}>
              <div class="issue-link" role="status">
                <Spinner />
                <span class="issue-link-text">{i18n.t("issues.composerLoading", { number: draft.number ?? 0 })}</span>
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
                    <Button size="sm" onClick={() => navigate("/settings")}>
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
    </div>
  );
}

export function ThreadPage(): JSX.Element {
  const params = useParams<{ threadId: string }>();
  // Keyed: another thread is another view (store, subscription and scroll), never a reused one.
  return (
    <Show when={params.threadId} keyed>
      {(threadId) => <ThreadView threadId={threadId} />}
    </Show>
  );
}
