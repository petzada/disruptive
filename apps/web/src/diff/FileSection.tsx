/**
 * One file in the diff (screen 11, `.dfile`): the sticky header (open/close, path, +/−, "Visto" and
 * the actions: copy the path, discard the changes) and the body. The patch is asked for only when
 * the section comes near the viewport and is open.
 */
import type { DiffFile, PrReviewCommentThread } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, Icon, Menu, MenuContent, MenuItem, MenuTrigger, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, Match, onSettled, Show, Switch } from "solid-js";

import { parsePatch } from "../lib/diff/patch.ts";
import { useDiffScreen } from "./context.ts";
import { FileBody } from "./FileBody.tsx";
import { FileDelta } from "./FileTree.tsx";

export function FileSection(props: {
  readonly file: DiffFile;
  threads?: readonly PrReviewCommentThread[] | undefined;
}): JSX.Element {
  const i18n = useI18n();
  const screen = useDiffScreen();
  const controller = screen.controller;
  const path = () => props.file.path;
  const collapsed = createMemo(() => screen.isCollapsed(path()));
  const seen = () => controller.state.seen[path()] !== undefined;
  const entry = () => controller.state.patches[path()];
  const [near, setNear] = createSignal(typeof IntersectionObserver === "undefined");
  let section: HTMLElement | undefined;

  onSettled(() => {
    screen.registerSection(path(), section);
    if (near() || section === undefined) return () => screen.registerSection(path(), undefined);
    const observer = new IntersectionObserver((entries) => setNear(entries.some((item) => item.isIntersecting)), {
      rootMargin: "800px 0px",
    });
    observer.observe(section);
    return () => {
      observer.disconnect();
      screen.registerSection(path(), undefined);
    };
  });

  // Ask for the patch once the open section is near the viewport.
  const wanted = createMemo(() => near() && !collapsed() && entry() === undefined);
  createEffect(wanted, (want) => {
    // Outside the effect: the request writes the patches this effect reads.
    if (want) queueMicrotask(() => void controller.ensurePatch(path()));
  });

  const copyPath = () => {
    void navigator.clipboard?.writeText(path()).then(
      () =>
        screen.setUi((draft) => {
          draft.announcement = path();
        }),
      () => {
        // No clipboard permission: the path is still in the header, selectable.
      },
    );
  };

  /** The line "Abrir no editor" goes to: the selected line of this file, else the first change. */
  const editorLine = (): number | undefined => {
    const patch = entry()?.patch;
    if (patch === undefined) return undefined;
    const parsed = parsePatch(patch);
    const selection = screen.ui.selection;
    if (selection !== undefined && selection.path === path()) {
      const picked = parsed.lines[selection.focus];
      const line = picked?.newNo ?? picked?.oldNo;
      if (line !== undefined) return line;
    }
    return parsed.lines.find((line) => line.kind !== "context")?.newNo ?? parsed.hunks[0]?.newStart;
  };

  return (
    <section
      class={["dfile", { collapsed: collapsed(), selected: screen.ui.selected === path() }]}
      aria-label={path()}
      ref={(element) => {
        section = element;
      }}
    >
      <div class="dfile-head">
        <button
          type="button"
          class="dfile-toggle"
          aria-expanded={collapsed() ? "false" : "true"}
          aria-label={collapsed() ? i18n.t("diff.expand", { path: path() }) : i18n.t("diff.collapse", { path: path() })}
          onClick={() => screen.toggleCollapsed(path())}
        >
          <Icon name={collapsed() ? "chevron-right" : "chevron-down"} />
        </button>
        <span class="mono ellipsis dfile-path" title={path()}>
          <Show when={props.file.from}>{(from) => <span class="cap">{`${from()} → `}</span>}</Show>
          {path()}
        </span>
        <FileDelta file={props.file} />
        <Show when={controller.state.changed[path()] !== undefined}>
          <span class="dchanged" title={i18n.t("diff.changed")}>
            <span class="visually-hidden">{i18n.t("diff.changed")}</span>
          </span>
        </Show>
        <span class="dfile-spacer" />
        <Button
          variant="ghost"
          size="sm"
          class="seen-btn"
          icon={seen() ? "square-check" : "square"}
          pressed={seen()}
          aria-label={i18n.t("diff.seenLabel", { path: path() })}
          onClick={() => {
            const wasSeen = seen();
            controller.toggleSeen(path());
            // Marking as seen closes the file; unmarking opens it again.
            screen.setUi((draft) => {
              draft.collapsedFiles[path()] = !wasSeen;
            });
          }}
        >
          {i18n.t("diff.seen")}
        </Button>
        <Menu placement="bottom-end">
          <MenuTrigger
            variant="ghost"
            size="sm"
            class="btn-icon"
            icon="dots"
            aria-label={i18n.t("diff.actions", { path: path() })}
          />
          <MenuContent>
            <Show when={screen.openFile !== undefined && props.file.status !== "D"}>
              <MenuItem icon="file-code" onSelect={() => screen.openFile?.(path(), editorLine())}>
                {i18n.t("diff.openInEditor")}
              </MenuItem>
            </Show>
            <MenuItem icon="copy" onSelect={copyPath}>
              {i18n.t("diff.copyPath")}
            </MenuItem>
            <Show when={!props.threads}>
              <MenuItem
                icon="trash"
                destructive
                onSelect={() =>
                  screen.setUi((draft) => {
                    draft.discarding = path();
                  })
                }
              >
                {i18n.t("diff.discard")}
              </MenuItem>
            </Show>
          </MenuContent>
        </Menu>
      </div>
      <Show when={!collapsed()}>
        <Switch>
          <Match when={props.file.binary}>
            <p class="dnote cap">{i18n.t("diff.binary")}</p>
          </Match>
          <Match when={entry() === undefined || entry()?.status === "loading"}>
            <div class="dnote">
              <Spinner label={i18n.t("diff.loadingFile")} />
            </div>
          </Match>
          <Match when={entry()?.status === "error"}>
            <div class="dnote">
              <span class="cap">{i18n.t("diff.loadFileFailed")}</span>{" "}
              <Button variant="ghost" size="sm" icon="refresh" onClick={() => void controller.retryPatch(path())}>
                {i18n.t("diff.retry")}
              </Button>
            </div>
          </Match>
          <Match when={entry()?.patch === undefined}>
            <p class="dnote cap">{i18n.t(entry()?.truncated === true ? "diff.omitted" : "diff.noLines")}</p>
          </Match>
          <Match when={entry()?.patch}>
            {(patch) => (
              <>
                <FileBody threads={props.threads} file={props.file} patch={patch()} />
                <Show when={entry()?.truncated === true}>
                  <p class="dnote cap">
                    <Icon name="alert-triangle" /> {i18n.t("diff.truncated")}
                  </p>
                </Show>
              </>
            )}
          </Match>
        </Switch>
      </Show>
    </section>
  );
}
