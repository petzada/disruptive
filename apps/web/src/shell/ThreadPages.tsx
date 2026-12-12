/**
 * Center pages the sidebar opens. Placeholders until the composer (spec m1/02) and the conversation
 * (spec m1/03) arrive: `/new/:projectId` ("Nova thread", `Ctrl+N`) and `/thread/:threadId`.
 */
import { useI18n } from "@disruptive/i18n";
import { Icon } from "@disruptive/ui";
import { useParams } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, Show } from "solid-js";

import { useProjects } from "../lib/projects/store.ts";

export function NewThreadPage(): JSX.Element {
  const i18n = useI18n();
  const params = useParams<{ projectId?: string }>();
  const projects = useProjects();
  const project = createMemo(() => {
    const id = params.projectId;
    return id === undefined ? undefined : projects.state.projects[id];
  });
  return (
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
              <p class="empty-text">{i18n.t("thread.newPlaceholder")}</p>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}

export function ThreadPage(): JSX.Element {
  const i18n = useI18n();
  const params = useParams<{ threadId: string }>();
  const projects = useProjects();
  const thread = createMemo(() => {
    for (const threads of Object.values(projects.state.threads)) {
      const found = threads.find((candidate) => candidate.id === params.threadId);
      if (found !== undefined) return found;
    }
    return undefined;
  });
  return (
    <div class="scroll">
      <div class="empty">
        <Show when={thread()} fallback={<p class="empty-text">{i18n.t("thread.notFound")}</p>}>
          {(current) => (
            <>
              <h1 class="empty-title">{current().title}</h1>
              <p class="empty-text">{i18n.t("thread.placeholder")}</p>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}
