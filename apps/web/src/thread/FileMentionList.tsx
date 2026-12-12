/**
 * The list of `@` (spec m1/04 §Composer; items as in design/guide-mencao.html): files and folders of
 * the worktree that match what was typed after the `@`, best first. It is the listbox of the
 * composer's combobox: the focus stays in the text box, which moves the active option
 * (`aria-activedescendant`). The mouse picks too (without taking the focus).
 */
import type { WorkspaceEntry } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Icon, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, For, Match, Show, Switch } from "solid-js";

export interface MentionListState {
  readonly open: boolean;
  /** What was typed after the `@`. */
  readonly query: string;
  readonly items: ReadonlyArray<WorkspaceEntry>;
  /** Index of the active option, -1 for none. */
  readonly active: number;
  /** A search is on its way (the previous items stay meanwhile). */
  readonly loading: boolean;
  readonly failed: boolean;
}

export interface FileMentionListProps {
  readonly id: string;
  readonly optionId: (index: number) => string;
  readonly state: MentionListState;
  readonly onPick: (entry: WorkspaceEntry) => void;
  readonly onHover: (index: number) => void;
}

/** `src/checkout/tax.ts` → name `tax.ts`, folder `src/checkout`. */
export function splitPath(path: string): { readonly name: string; readonly dir: string } {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? { name: path, dir: "" } : { name: path.slice(cut + 1), dir: path.slice(0, cut) };
}

export function FileMentionList(props: FileMentionListProps): JSX.Element {
  const i18n = useI18n();
  // The active option stays in view while the keyboard moves it.
  createEffect(
    () => props.state.active,
    (active) => {
      if (active < 0) return;
      document.getElementById(props.optionId(active))?.scrollIntoView?.({ block: "nearest" });
    },
  );

  return (
    <div class="mention-pop" role="presentation">
      <div class="mention-head" aria-hidden="true">
        <span>
          {props.state.query === ""
            ? i18n.t("thread.mention.title")
            : i18n.t("thread.mention.titleQuery", { query: props.state.query })}
        </span>
        <Show when={props.state.loading}>
          <Spinner />
        </Show>
      </div>
      <div
        class="mention-list"
        id={props.id}
        role="listbox"
        aria-label={i18n.t("thread.mention.label")}
        aria-busy={props.state.loading ? "true" : "false"}
        onMouseDown={(event) => event.preventDefault()}
      >
        <For each={props.state.items}>
          {(entry, index) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents: the keys go to the combobox (the text box), as the pattern says
            <div
              id={props.optionId(index())}
              role="option"
              tabindex={-1}
              class={["mention-opt", { active: index() === props.state.active }]}
              aria-selected={index() === props.state.active ? "true" : "false"}
              data-path={entry.path}
              onMouseMove={() => {
                if (index() !== props.state.active) props.onHover(index());
              }}
              onClick={() => props.onPick(entry)}
            >
              <Icon name={entry.kind === "dir" ? "folder" : "file"} />
              <span class="mention-name">
                {splitPath(entry.path).name}
                {entry.kind === "dir" ? "/" : ""}
              </span>
              <span class="mention-dir">{splitPath(entry.path).dir}</span>
            </div>
          )}
        </For>
      </div>
      <Switch>
        <Match when={props.state.failed}>
          <p class="mention-empty" role="status">
            {i18n.t("thread.mention.failed")}
          </p>
        </Match>
        <Match when={!props.state.loading && props.state.items.length === 0}>
          <p class="mention-empty" role="status">
            {props.state.query === ""
              ? i18n.t("thread.mention.emptyFolder")
              : i18n.t("thread.mention.none", { query: props.state.query })}
          </p>
        </Match>
      </Switch>
    </div>
  );
}
