/**
 * Center pages the sidebar opens: `/new/:projectId` ("Nova thread", `Ctrl+N`: the first message
 * creates the thread with `thread.create` and opens it) and `/thread/:threadId` (the conversation,
 * spec m1/03).
 */
import type { Part } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon } from "@disruptive/ui";
import { useNavigate, useParams } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";

import { useAde } from "../lib/ade/context.ts";
import { type Failure, failureOf, useProjects } from "../lib/projects/store.ts";
import { Composer } from "../thread/Composer.tsx";
import { ThreadView } from "../thread/ThreadView.tsx";

const FOLDER_OPTION = "folder";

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
  const searchProject = async (projectId: string, query: string) => {
    const client = ade.client;
    if (client === undefined) return [];
    return client.run((rpc) => rpc["workspace.searchFiles"]({ projectId, query }));
  };

  /** The first message creates the thread; "Trabalhar na pasta atual" creates it without a worktree. */
  const create = async (parts: Part[], _delivery: unknown, option?: string): Promise<boolean> => {
    const current = project();
    const client = ade.client;
    if (current === undefined || client === undefined) return false;
    try {
      const thread = await client.run((rpc) =>
        rpc["thread.create"]({
          projectId: current.id,
          parts,
          ...(option === FOLDER_OPTION ? { mode: "folder" as const } : {}),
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
            header={
              <Show when={failure()}>
                {(current) => (
                  <div class="notice danger" role="alert">
                    <Icon name="alert-circle" />
                    <span class="notice-text">{i18n.t(current().key as TranslationKey, current().vars)}</span>
                  </div>
                )}
              </Show>
            }
          />
        )}
      </Show>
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
