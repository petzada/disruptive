/**
 * The Context tab bound to the ade-server: one controller per open thread (`thread.get`, `pr.status`
 * and the feed), the files it changed (`diff.get`, the same list as "Revisar"), the project name, and
 * where a file click goes: the Files tab (spec m1/06), or the diff screen when there is none.
 */
import { useI18n } from "@disruptive/i18n";
import { useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, onCleanup } from "solid-js";

import { useAde } from "../lib/ade/context.ts";
import { followEvents } from "../lib/ade/events.ts";
import {
  adeContextApi,
  createContextController,
  createReloadScheduler,
  reloadsChangedFiles,
} from "../lib/context/store.ts";
import { adeDiffApi, createDiffController } from "../lib/diff/store.ts";
import { useFilesHub } from "../lib/files/hub.ts";
import { useProjectActions } from "../lib/projects/actions.ts";
import { type Projects, useProjects } from "../lib/projects/store.ts";
import { ContextPanel } from "./ContextPanel.tsx";

/** The projects store when there is one (the app); galleries may render without it. */
function maybeProjects(): Projects | undefined {
  try {
    return useProjects();
  } catch {
    return undefined;
  }
}

export function ContextTab(props: { readonly threadId: string }): JSX.Element {
  const ade = useAde();
  const client = ade.client;
  const navigate = useNavigate();
  const actions = useProjectActions();
  const projects = maybeProjects();
  const controller = createContextController(client === undefined ? undefined : adeContextApi(client), props.threadId);
  const files = createDiffController(client === undefined ? undefined : adeDiffApi(client), props.threadId);
  onCleanup(files.dispose);
  // Archiving (or any change of the thread or its worktree) reads the changed files again.
  const reloadFiles = createReloadScheduler(() => void files.load());
  onCleanup(reloadFiles.dispose);

  if (client !== undefined) {
    const follower = followEvents(client, {
      resyncOnReconnect: true,
      resync: async () => {
        await Promise.all([controller.load(), files.load()]);
      },
      onEvent: (event) => {
        controller.handleEvent(event);
        if (reloadsChangedFiles(event, props.threadId)) reloadFiles.schedule();
        else files.handleEvent(event);
      },
    });
    onCleanup(() => follower.stop());
  } else {
    // Out of the component body: Solid forbids writing to a store while the component is created.
    queueMicrotask(() => {
      void controller.load();
      void files.load();
    });
  }

  const projectName = createMemo(() => {
    const projectId = controller.state.thread?.projectId;
    return projectId === undefined ? undefined : projects?.state.projects[projectId]?.name;
  });
  const openReview = () => navigate(`/thread/${encodeURIComponent(props.threadId)}?review=1`);
  // The Files tab (1.6.3) opens the file in the editor; without it (dev pages), the review screen.
  const filesHub = useFilesHub();
  const openFile = (path: string) => {
    if (filesHub !== undefined) filesHub.open({ threadId: props.threadId, path });
    else openReview();
  };

  return (
    <ContextPanel
      controller={controller}
      files={files}
      projectName={projectName()}
      offline={client === undefined || ade.state() !== "open"}
      revealFolder={actions.revealFolder}
      onOpenFile={openFile}
      onOpenReview={openReview}
    />
  );
}

/** What the tab shows outside a thread. */
export function ContextEmpty(): JSX.Element {
  const i18n = useI18n();
  return <p class="panel-empty">{i18n.t("context.noThread")}</p>;
}
