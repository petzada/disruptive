/**
 * The Arquivos tab of the right panel (ADR 0003 §Layout): the tree of the active thread's worktree.
 * A file opens in the editor screen, in the center (screen 15).
 */
import { useI18n } from "@disruptive/i18n";
import { useLocation } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, Show } from "solid-js";

import { useFilesHub } from "../lib/files/hub.ts";
import { threadIdFromPath } from "../shell/sidebar/Sidebar.tsx";
import { FileTreeView } from "./FileTreeView.tsx";
import "./files.css";

export function FilesPanel(): JSX.Element {
  const i18n = useI18n();
  const hub = useFilesHub();
  const location = useLocation();
  const threadId = createMemo(() => threadIdFromPath(location.pathname));
  const files = createMemo(() => {
    const id = threadId();
    return id === undefined ? undefined : hub?.forThread(id);
  });

  // The tree of a thread loads the first time it shows.
  createEffect(files, (current) => {
    if (current !== undefined && current.tree.state.dirs[""] === undefined) void current.tree.load();
  });

  return (
    <Show
      when={files()}
      fallback={
        <div class="panel-scroll">
          <p class="panel-empty">{i18n.t("files.panel.noThread")}</p>
        </div>
      }
    >
      {(current) => (
        <div class="fpanel">
          <FileTreeView
            tree={current().tree}
            idPrefix="fpanel"
            selected={current().editor.state.active}
            onOpen={(path) => {
              const id = threadId();
              if (id !== undefined) hub?.open({ threadId: id, path });
            }}
          />
        </div>
      )}
    </Show>
  );
}
