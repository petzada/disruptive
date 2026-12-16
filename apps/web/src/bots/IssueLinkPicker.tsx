/**
 * "Ligar issue" of the task dialog (spec M3-06 [3.6.2]): pick one repository of the bot project and search its
 * open issues through `GET /projects/:id/github-issues` (debounced; a newer search drops the answer of an older
 * one). Keyboard of a combobox: ↑↓ move, Enter links, Esc is left to the dialog.
 *
 * Issue titles come from GitHub: external content, rendered only as text and marked as such.
 */
import type { BotsErrorCode } from "@disruptive/desktop";
import { useI18n } from "@disruptive/i18n";
import { Badge, Button, Icon, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  createUniqueId,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import type { BoardIssue } from "../lib/bots/board.ts";
import { toBotsError } from "../lib/bots/errors.ts";
import "../issues/issues.css";

export interface IssueLinkPickerProps {
  /** `owner/name` of each repository of the project. */
  readonly repos: readonly string[];
  readonly value: BoardIssue | undefined;
  readonly onChange: (issue: BoardIssue | undefined) => void;
  /** `GET github-issues`; rejects with the contract error. */
  readonly load: (repo: string, query: string, page: number) => Promise<readonly BoardIssue[]>;
  readonly disabled?: boolean | undefined;
  /** Wait after the last key before searching. Default 300 ms. */
  readonly debounceMs?: number | undefined;
}

interface SearchState {
  status: "loading" | "ready" | "failed";
  items: BoardIssue[];
  page: number;
  /** The last page came back with issues: there may be more. */
  more: boolean;
  loadingMore: boolean;
  active: number;
  error: BotsErrorCode | undefined;
}

export function IssueLinkPicker(props: IssueLinkPickerProps): JSX.Element {
  const i18n = useI18n();
  const uid = createUniqueId();
  const listId = `bd-issues-${uid}`;
  const repoId = `bd-issue-repo-${uid}`;
  const optionId = (index: number) => `${listId}-${index}`;
  const [pickedRepo, setRepo] = createSignal("");
  const [query, setQuery] = createSignal("");
  const [state, setState] = createStore<SearchState>({
    status: "loading",
    items: [],
    page: 1,
    more: false,
    loadingMore: false,
    active: 0,
    error: undefined,
  });
  const repo = createMemo(() => (props.repos.includes(pickedRepo()) ? pickedRepo() : (props.repos[0] ?? "")));
  /** Answers of older searches (another repository, older text, a closed dialog) are dropped. */
  let generation = 0;
  onCleanup(() => {
    generation += 1;
  });

  const fetchPage = async (name: string, text: string, page: number) => {
    const mine = ++generation;
    setState((draft) => {
      if (page === 1) {
        draft.status = "loading";
        draft.error = undefined;
      } else draft.loadingMore = true;
    });
    try {
      const items = await props.load(name, text, page);
      if (mine !== generation) return;
      setState((draft) => {
        if (page === 1) {
          draft.items = [...items];
          draft.active = 0;
        } else {
          const known = new Set(draft.items.map((item) => item.number));
          draft.items.push(...items.filter((item) => !known.has(item.number)));
        }
        draft.page = page;
        draft.more = items.length > 0;
        draft.status = "ready";
        draft.loadingMore = false;
      });
    } catch (cause) {
      if (mine !== generation) return;
      const error = toBotsError(cause).code;
      setState((draft) => {
        draft.error = error;
        draft.loadingMore = false;
        if (page === 1) draft.status = "failed";
      });
    }
  };

  // A new repository searches at once; typing searches again after a pause.
  createEffect(
    () => (props.value === undefined && repo() !== "" ? { repo: repo(), text: query().trim() } : undefined),
    (next, previous) => {
      if (next === undefined) {
        generation += 1;
        return;
      }
      if (previous === undefined || previous.repo !== next.repo) {
        void fetchPage(next.repo, next.text, 1);
        return;
      }
      if (previous.text === next.text) return;
      const timer = setTimeout(() => void fetchPage(next.repo, next.text, 1), props.debounceMs ?? 300);
      return () => clearTimeout(timer);
    },
  );

  const pick = (index: number) => {
    const issue = state.items[index];
    if (issue === undefined) return;
    props.onChange(issue);
  };

  const move = (index: number) => {
    const count = state.items.length;
    if (count === 0) return;
    const next = Math.max(0, Math.min(count - 1, index));
    setState((draft) => {
      draft.active = next;
    });
    queueMicrotask(() => document.getElementById(optionId(next))?.scrollIntoView?.({ block: "nearest" }));
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      move(state.active + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      move(state.active - 1);
    } else if (event.key === "Enter") {
      // Enter links the highlighted issue instead of submitting the task form.
      event.preventDefault();
      pick(state.active);
    }
  };

  return (
    <fieldset class="bd-issue" disabled={props.disabled === true}>
      <legend class="bd-issue-legend">{i18n.t("board.issues.label")}</legend>
      <Show
        when={props.value}
        fallback={
          <Show when={props.repos.length > 0} fallback={<p class="cap">{i18n.t("board.issues.noRepos")}</p>}>
            <div class="bd-issue-row">
              <label class="bd-issue-label" for={repoId}>
                {i18n.t("board.issues.repo")}
              </label>
              <select
                id={repoId}
                class="text mono"
                value={repo()}
                onChange={(event) => setRepo(event.currentTarget.value)}
              >
                <For each={props.repos}>{(name) => <option value={name}>{name}</option>}</For>
              </select>
            </div>
            <div class="issue-search">
              <Icon name="search" />
              <input
                type="search"
                class="issue-search-input"
                role="combobox"
                aria-label={i18n.t("board.issues.search")}
                aria-expanded={state.items.length > 0 ? "true" : "false"}
                aria-controls={listId}
                aria-autocomplete="list"
                aria-activedescendant={state.items.length > 0 ? optionId(state.active) : undefined}
                aria-describedby={`${listId}-hint`}
                placeholder={i18n.t("board.issues.searchPlaceholder")}
                maxlength={120}
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={onKeyDown}
              />
            </div>
            <p class="cap bd-issue-hint" id={`${listId}-hint`}>
              <Icon name="world" /> {i18n.t("board.issues.externalHint")} {i18n.t("board.issues.keys")}
            </p>
            <div class="bd-issue-body" aria-busy={state.status === "loading" ? "true" : "false"}>
              <Switch>
                <Match when={state.status === "loading"}>
                  <div class="issue-state" role="status">
                    <Spinner />
                    <span>{i18n.t("board.issues.loading")}</span>
                  </div>
                </Match>
                <Match when={state.status === "failed"}>
                  <div class="issue-state" role="alert">
                    <span>
                      {i18n.t(state.error === "forbidden" ? "board.issues.forbidden" : "board.issues.failed")}
                    </span>
                    <Button size="sm" onClick={() => void fetchPage(repo(), query().trim(), 1)}>
                      {i18n.t("board.issues.retry")}
                    </Button>
                  </div>
                </Match>
                <Match when={state.items.length === 0}>
                  <div class="issue-state" role="status">
                    <Show when={query().trim() !== ""} fallback={i18n.t("board.issues.empty")}>
                      {i18n.t("board.issues.noResults", { query: query().trim() })}
                    </Show>
                  </div>
                </Match>
                <Match when={true}>
                  <div id={listId} class="issue-list" role="listbox" aria-label={i18n.t("board.issues.list")}>
                    <For each={state.items}>
                      {(issue, index) => (
                        // biome-ignore lint/a11y/useKeyWithClickEvents: the combobox input handles the keyboard.
                        <div
                          id={optionId(index())}
                          class={["issue-item", { selected: state.active === index() }]}
                          role="option"
                          tabindex={-1}
                          aria-selected={state.active === index() ? "true" : "false"}
                          data-issue-number={issue.number}
                          onClick={() => pick(index())}
                        >
                          <Icon name="circle-dot" />
                          <span class="issue-text">
                            <span class="issue-title">{issue.title}</span>
                            <span class="issue-meta mono">
                              {issue.repo}#{issue.number}
                            </span>
                          </span>
                        </div>
                      )}
                    </For>
                  </div>
                  <Show when={state.more}>
                    <div class="issue-more">
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={state.loadingMore}
                        onClick={() => void fetchPage(repo(), query().trim(), state.page + 1)}
                      >
                        {i18n.t("board.issues.more")}
                      </Button>
                    </div>
                  </Show>
                </Match>
              </Switch>
            </div>
          </Show>
        }
      >
        {(issue) => (
          <div class="bd-issue-picked" data-issue-number={issue().number}>
            <Icon name="circle-dot" />
            <span class="bd-issue-picked-text">
              <span class="issue-title">{issue().title}</span>
              <span class="issue-meta mono">
                {issue().repo}#{issue().number}
              </span>
            </span>
            <Badge tone="warn">{i18n.t("board.issues.external")}</Badge>
            <Button size="sm" variant="ghost" onClick={() => props.onChange(undefined)}>
              {i18n.t("board.issues.remove")}
            </Button>
          </div>
        )}
      </Show>
    </fieldset>
  );
}
