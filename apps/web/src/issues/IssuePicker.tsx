/**
 * "A partir de uma issue" (spec m1/07 §Issue vira thread): the open issues of the project's
 * repository, with search (debounced), "Carregar mais" and the keyboard of a combobox (↑↓ move,
 * Enter chooses, Esc closes). States: loading, empty, no results, error, no GitHub token ("Conecte
 * o GitHub") and project without a GitHub remote.
 *
 * Issue titles, labels and logins are external content: they are rendered as text only.
 */
import type { GitHubIssueSummary } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Badge, Button, Dialog, Icon, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, createStore, createUniqueId, For, Match, Show, Switch } from "solid-js";

import { type IssueFailure, issueFailureOf } from "./failure.ts";

export interface IssuePage {
  readonly issues: ReadonlyArray<GitHubIssueSummary>;
  readonly nextPage?: number | undefined;
}

export interface IssuePickerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly projectName: string;
  /** `github.listIssues`; rejects with the RPC error. */
  readonly load: (query: string, page: number) => Promise<IssuePage>;
  readonly onPick: (issue: GitHubIssueSummary) => void;
  /** "Conecte o GitHub": opens Ajustes (the GitHub section is the extension point). */
  readonly onConnect: () => void;
  /** Wait after the last key before searching. Default 300 ms. */
  readonly debounceMs?: number | undefined;
}

interface PickerState {
  status: "loading" | "ready" | "failed";
  issues: GitHubIssueSummary[];
  nextPage: number | undefined;
  loadingMore: boolean;
  active: number;
  failure: IssueFailure | undefined;
}

const initial = (): PickerState => ({
  status: "loading",
  issues: [],
  nextPage: undefined,
  loadingMore: false,
  active: 0,
  failure: undefined,
});

export function IssuePicker(props: IssuePickerProps): JSX.Element {
  const i18n = useI18n();
  const listId = `issue-list-${createUniqueId()}`;
  const optionId = (index: number) => `${listId}-${index}`;
  const [query, setQuery] = createSignal("");
  const [state, setState] = createStore<PickerState>(initial());
  /** Answers of older searches are dropped. */
  let generation = 0;
  let searchInput: HTMLInputElement | undefined;

  // The search field takes the focus once the dialog has settled (Kobalte moves it on open).
  createEffect(
    () => props.open,
    (open) => {
      if (!open) return;
      const timer = setTimeout(() => searchInput?.focus(), 50);
      return () => clearTimeout(timer);
    },
  );

  const fetchPage = async (text: string, page: number) => {
    const mine = ++generation;
    setState((draft) => {
      if (page === 1) {
        draft.status = "loading";
        draft.failure = undefined;
      } else draft.loadingMore = true;
    });
    try {
      const result = await props.load(text, page);
      if (mine !== generation) return;
      setState((draft) => {
        if (page === 1) {
          draft.issues = [...result.issues];
          draft.active = 0;
        } else draft.issues.push(...result.issues);
        draft.nextPage = result.nextPage;
        draft.status = "ready";
        draft.loadingMore = false;
      });
    } catch (error) {
      if (mine !== generation) return;
      setState((draft) => {
        draft.failure = issueFailureOf(error);
        draft.loadingMore = false;
        if (page === 1) draft.status = "failed";
      });
    }
  };

  // Opening starts a fresh list; typing searches again after a pause (the Search API has a low limit).
  createEffect(
    () => (props.open ? query().trim() : undefined),
    (text, previous) => {
      if (text === undefined) {
        generation++;
        return;
      }
      if (previous === undefined) {
        void fetchPage(text, 1);
        return;
      }
      const timer = setTimeout(() => void fetchPage(text, 1), props.debounceMs ?? 300);
      return () => clearTimeout(timer);
    },
  );

  const close = () => {
    props.onOpenChange(false);
    setQuery("");
    setState((draft) => {
      Object.assign(draft, initial());
    });
  };

  const pick = (index: number) => {
    const issue = state.issues[index];
    if (issue === undefined) return;
    close();
    props.onPick(issue);
  };

  const move = (index: number) => {
    const count = state.issues.length;
    if (count === 0) return;
    const next = Math.max(0, Math.min(count - 1, index));
    setState((draft) => {
      draft.active = next;
    });
    queueMicrotask(() => document.getElementById(optionId(next))?.scrollIntoView?.({ block: "nearest" }));
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(state.active + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(state.active - 1);
        break;
      case "PageDown":
        event.preventDefault();
        move(state.active + 8);
        break;
      case "PageUp":
        event.preventDefault();
        move(state.active - 8);
        break;
      case "Enter":
        event.preventDefault();
        pick(state.active);
        break;
    }
  };

  const failureKey = () => state.failure?.kind;

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (open) props.onOpenChange(true);
        else close();
      }}
      class="issue-picker"
      title={i18n.t("issues.pickerTitle")}
      description={i18n.t("issues.pickerIn", { project: props.projectName })}
      actions={<Button onClick={close}>{i18n.t("issues.cancel")}</Button>}
    >
      <div class="issue-search">
        <Icon name="search" />
        <input
          type="search"
          class="issue-search-input"
          ref={(element) => {
            searchInput = element;
          }}
          role="combobox"
          aria-label={i18n.t("issues.searchLabel")}
          aria-expanded={state.issues.length > 0 ? "true" : "false"}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={state.issues.length > 0 ? optionId(state.active) : undefined}
          placeholder={i18n.t("issues.searchPlaceholder")}
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
      </div>

      <div class="issue-body" aria-busy={state.status === "loading" ? "true" : "false"}>
        <Switch>
          <Match when={state.status === "loading"}>
            <div class="issue-state" role="status">
              <Spinner />
              <span>{i18n.t("issues.loading")}</span>
            </div>
          </Match>
          <Match when={failureKey() === "auth"}>
            <div class="issue-state issue-card" role="alert">
              <Icon name="key" />
              <b>{i18n.t("issues.authTitle")}</b>
              <p>{i18n.t("issues.authText")}</p>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  close();
                  props.onConnect();
                }}
              >
                {i18n.t("issues.authAction")}
              </Button>
            </div>
          </Match>
          <Match when={failureKey() === "noRemote"}>
            <div class="issue-state issue-card" role="alert">
              <Icon name="plug-x" />
              <b>{i18n.t("issues.noRemoteTitle")}</b>
              <p>{i18n.t("issues.noRemoteText")}</p>
            </div>
          </Match>
          <Match when={state.status === "failed"}>
            <div class="issue-state issue-card" role="alert">
              <Icon name="alert-circle" />
              <b>{i18n.t("issues.failed")}</b>
              <Show when={state.failure}>
                {(failure) => <p>{i18n.t(failure().key as TranslationKey, failure().vars)}</p>}
              </Show>
              <Button size="sm" onClick={() => void fetchPage(query().trim(), 1)}>
                {i18n.t("issues.retry")}
              </Button>
            </div>
          </Match>
          <Match when={state.issues.length === 0}>
            <div class="issue-state" role="status">
              <Show when={query().trim() !== ""} fallback={i18n.t("issues.empty")}>
                {i18n.t("issues.noResults", { query: query().trim() })}
              </Show>
            </div>
          </Match>
          <Match when={true}>
            <div id={listId} class="issue-list" role="listbox" aria-label={i18n.t("issues.listLabel")}>
              <For each={state.issues} keyed={(issue) => issue.number}>
                {(issue, index) => (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: the combobox input handles the keyboard.
                  <div
                    id={optionId(index())}
                    class={["issue-item", { selected: state.active === index() }]}
                    role="option"
                    tabindex={-1}
                    aria-selected={state.active === index() ? "true" : "false"}
                    data-issue-number={issue().number}
                    onPointerMove={() => {
                      if (state.active === index()) return;
                      setState((draft) => {
                        draft.active = index();
                      });
                    }}
                    onClick={() => pick(index())}
                  >
                    <Icon name="circle-dot" />
                    <span class="issue-text">
                      <span class="issue-title">{issue().title}</span>
                      <span class="issue-meta">
                        {i18n.t("issues.meta", { number: issue().number, author: issue().author })}
                        <Show when={issue().comments > 0}>
                          {` · ${i18n.t("issues.comments", { count: issue().comments })}`}
                        </Show>
                      </span>
                    </span>
                    <span class="issue-labels">
                      <For each={issue().labels.slice(0, 3)} keyed={false}>
                        {(label) => <Badge>{label()}</Badge>}
                      </For>
                    </span>
                  </div>
                )}
              </For>
            </div>
            <Show when={state.nextPage}>
              {(page) => (
                <div class="issue-more">
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={state.loadingMore}
                    onClick={() => void fetchPage(query().trim(), page())}
                  >
                    {i18n.t("issues.loadMore")}
                  </Button>
                </div>
              )}
            </Show>
          </Match>
        </Switch>
      </div>
      <p class="issue-keys" aria-hidden="true">
        {i18n.t("issues.keys")}
      </p>
    </Dialog>
  );
}
