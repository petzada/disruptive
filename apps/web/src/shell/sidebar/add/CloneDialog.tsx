/**
 * "Clonar do GitHub" (spec m1/01): the repositories of the default owners (or of `dono/` typed in the
 * field), filtered as you type, or an `owner/name`/URL pasted in the same field; the destination
 * folder (from `project.defaults`, changeable); then the clone with its progress (`clone.progress`)
 * and "Cancelar clone". Without a GitHub token: the "Conecte o GitHub" card with the link to Ajustes.
 *
 * Keyboard of a combobox: ↑↓ move, Enter clones the active one, Esc closes (not while cloning).
 * Repository names are external content: rendered as text only.
 */
import type { CloneProgress, GitHubRepo, Project } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Badge, Button, Dialog, Icon, Input, Spinner } from "@disruptive/ui";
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

import {
  type AddProjectApi,
  cloneFolderName,
  clonePhaseKey,
  filterRepos,
  isRepoShorthand,
  joinPath,
  readRepoQuery,
} from "../../../lib/projects/add.ts";
import { type Failure, failureOf } from "../../../lib/projects/store.ts";

export interface CloneDialogProps {
  readonly initialRepo?: string;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly api: AddProjectApi;
  readonly onCloned: (project: Project) => void;
  /** "Conecte o GitHub": opens Ajustes › GitHub. */
  readonly onConnect: () => void;
  /** Inside Tauri: "Trocar" opens the native folder picker for the destination. */
  readonly pickFolder?:
    | ((options: { readonly title: string; readonly defaultPath?: string }) => Promise<string | null>)
    | undefined;
  /** Wait after the last key before listing another owner. Default 300 ms. */
  readonly debounceMs?: number | undefined;
}

interface ListState {
  status: "loading" | "ready" | "failed";
  repos: GitHubRepo[];
  /** Owner of `repos`; `""` for the default owners. */
  owner: string;
  failure: (Failure & { readonly auth: boolean }) | undefined;
}

interface CloneState {
  step: "pick" | "cloning" | "failed";
  repo: string;
  percent: number;
  phase: CloneProgress["phase"];
  cancelling: boolean;
  failure: (Failure & { readonly auth: boolean }) | undefined;
}

/** One row of the list: a repository, or the address typed in the field. */
interface Option {
  readonly repo: string;
  readonly direct: boolean;
  readonly private: boolean;
}

const tagOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "_tag" in error ? (error as { _tag: unknown })._tag : undefined;

const describe = (error: unknown) => ({ ...failureOf(error), auth: tagOf(error) === "GitHubAuthMissing" });

const idleClone = (): CloneState => ({
  step: "pick",
  repo: "",
  percent: 0,
  phase: "starting",
  cancelling: false,
  failure: undefined,
});

export function CloneDialog(props: CloneDialogProps): JSX.Element {
  const i18n = useI18n();
  const listId = `clone-list-${createUniqueId()}`;
  const optionId = (index: number) => `${listId}-${index}`;
  const [query, setQuery] = createSignal(props.initialRepo ?? "");
  const [parentDir, setParentDir] = createSignal("");
  const [active, setActive] = createSignal(0);
  const [list, setList] = createStore<ListState>({ status: "loading", repos: [], owner: "", failure: undefined });
  const [clone, setClone] = createStore<CloneState>(idleClone());
  /** Answers of older lists are dropped. */
  let generation = 0;
  let searchInput: HTMLInputElement | undefined;

  const parsed = createMemo(() => readRepoQuery(query()));
  /** Owner whose repositories the list should show: the typed `dono/`, else the defaults (`""`). */
  const wantedOwner = createMemo(() => {
    const read = parsed();
    return read.kind === "owner" ? read.owner.toLowerCase() : "";
  });

  const options = createMemo((): Option[] => {
    const read = parsed();
    const text = query().trim();
    const filter = read.kind === "owner" ? read.filter : read.kind === "filter" ? read.filter : "";
    const repos =
      read.kind === "url"
        ? []
        : filterRepos(list.repos, read.kind === "owner" ? `${read.owner}/${filter}` : filter).map(
            (repo): Option => ({ repo: repo.fullName, direct: false, private: repo.private }),
          );
    const typed = read.kind === "url" || isRepoShorthand(text);
    const listed = repos.some((option) => option.repo.toLowerCase() === text.toLowerCase());
    return typed && !listed ? [{ repo: text, direct: true, private: false }, ...repos] : repos;
  });

  const selected = createMemo(() => options()[Math.min(active(), Math.max(0, options().length - 1))]);
  const destination = createMemo(() => {
    const option = selected();
    const parent = parentDir().trim();
    return option === undefined || parent === "" ? undefined : joinPath(parent, cloneFolderName(option.repo));
  });

  const loadRepos = async (owner: string) => {
    const mine = ++generation;
    setList((draft) => {
      draft.status = "loading";
      draft.failure = undefined;
    });
    try {
      const repos = await props.api.listRepos(owner === "" ? undefined : owner);
      if (mine !== generation) return;
      setList((draft) => {
        draft.repos = [...repos];
        draft.owner = owner;
        draft.status = "ready";
      });
      setActive(0);
    } catch (error) {
      if (mine !== generation) return;
      setList((draft) => {
        draft.repos = [];
        draft.owner = owner;
        draft.status = "failed";
        draft.failure = describe(error);
      });
    }
  };

  // Opening loads the defaults (folder and the default owners); `dono/` lists that owner after a pause.
  createEffect(
    () => (props.open ? wantedOwner() : undefined),
    (owner, previous) => {
      if (owner === undefined) {
        generation++;
        return;
      }
      if (previous === undefined) {
        void loadRepos(owner);
        return;
      }
      if (owner === list.owner) return;
      const timer = setTimeout(() => void loadRepos(owner), props.debounceMs ?? 300);
      return () => clearTimeout(timer);
    },
  );

  createEffect(
    () => props.open,
    (open) => {
      if (!open) return;
      void props.api.defaults().then(
        (defaults) => {
          if (parentDir() === "") setParentDir(defaults.cloneDir);
        },
        () => {
          // Without defaults the field stays empty and asks for a folder.
        },
      );
      const timer = setTimeout(() => searchInput?.focus(), 50);
      return () => clearTimeout(timer);
    },
  );

  const stopProgress: { current: (() => void) | undefined } = { current: undefined };
  onCleanup(() => stopProgress.current?.());

  const reset = () => {
    setQuery("");
    setActive(0);
    setClone((draft) => {
      Object.assign(draft, idleClone());
    });
  };

  const close = () => {
    if (clone.step === "cloning") return;
    reset();
    props.onClose();
  };

  const start = async (option: Option | undefined) => {
    const parent = parentDir().trim();
    if (option === undefined || parent === "" || clone.step === "cloning") return;
    setClone((draft) => {
      Object.assign(draft, idleClone(), { step: "cloning", repo: option.repo });
    });
    stopProgress.current = props.api.onCloneProgress((progress) => {
      if (progress.repo !== option.repo) return;
      setClone((draft) => {
        draft.phase = progress.phase;
        draft.percent = Math.max(0, Math.min(100, progress.percent));
      });
    });
    try {
      const project = await props.api.clone(option.repo, parent);
      stopProgress.current?.();
      setClone((draft) => {
        draft.step = "pick";
      });
      props.onCloned(project);
      reset();
      props.onClose();
    } catch (error) {
      stopProgress.current?.();
      if (tagOf(error) === "Cancelled") {
        setClone((draft) => {
          Object.assign(draft, idleClone());
        });
        queueMicrotask(() => searchInput?.focus());
        return;
      }
      setClone((draft) => {
        draft.step = "failed";
        draft.cancelling = false;
        draft.failure = describe(error);
      });
    }
  };

  const cancel = () => {
    if (clone.cancelling) return;
    setClone((draft) => {
      draft.cancelling = true;
    });
    void props.api.cancelClone(clone.repo).catch(() => {
      setClone((draft) => {
        draft.cancelling = false;
      });
    });
  };

  const move = (index: number) => {
    const count = options().length;
    if (count === 0) return;
    const next = Math.max(0, Math.min(count - 1, index));
    setActive(next);
    queueMicrotask(() => document.getElementById(optionId(next))?.scrollIntoView?.({ block: "nearest" }));
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(active() + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(active() - 1);
        break;
      case "Enter":
        event.preventDefault();
        void start(selected());
        break;
    }
  };

  const changeDestination = async () => {
    const pick = props.pickFolder;
    if (pick === undefined) return;
    const picked = await pick({
      title: i18n.t("addProject.clone.destPickerTitle"),
      ...(parentDir() === "" ? {} : { defaultPath: parentDir() }),
    }).catch(() => null);
    if (picked !== null) setParentDir(picked);
  };

  const percentText = () => i18n.format.number(clone.percent / 100, { style: "percent" });
  const failureText = (failure: Failure) => i18n.t(failure.key as TranslationKey, failure.vars);

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      dismissible={clone.step !== "cloning"}
      class="add-dialog add-clone"
      title={i18n.t("addProject.clone.title")}
      description={i18n.t("addProject.clone.description")}
      actions={
        <Switch>
          <Match when={clone.step === "cloning"}>
            <Button loading={clone.cancelling} onClick={cancel}>
              {i18n.t("addProject.clone.cancelClone")}
            </Button>
          </Match>
          <Match when={clone.step === "failed"}>
            <Button
              onClick={() =>
                setClone((draft) => {
                  Object.assign(draft, idleClone());
                })
              }
            >
              {i18n.t("addProject.clone.back")}
            </Button>
            <Show when={clone.failure?.auth !== true}>
              <Button variant="primary" onClick={() => void start({ repo: clone.repo, direct: true, private: false })}>
                {i18n.t("addProject.clone.retry")}
              </Button>
            </Show>
          </Match>
          <Match when={true}>
            <Button onClick={close}>{i18n.t("addProject.clone.cancel")}</Button>
            <Button
              variant="primary"
              icon="git-branch"
              disabled={selected() === undefined || parentDir().trim() === ""}
              onClick={() => void start(selected())}
            >
              {i18n.t("addProject.clone.confirm")}
            </Button>
          </Match>
        </Switch>
      }
    >
      <Switch>
        <Match when={clone.step === "cloning"}>
          <div class="add-progress" role="status">
            <div class="add-progress-head">
              <Icon name="git-branch" />
              <span class="add-progress-repo">{i18n.t("addProject.clone.cloning", { repo: clone.repo })}</span>
              <span class="add-progress-percent">{percentText()}</span>
            </div>
            <div
              class="add-meter"
              role="progressbar"
              aria-label={i18n.t("addProject.clone.progressLabel")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={clone.percent}
              aria-valuetext={`${i18n.t(clonePhaseKey(clone.phase))} · ${percentText()}`}
            >
              <i style={{ width: `${clone.percent}%` }} />
            </div>
            <p class="add-progress-phase">{i18n.t(clonePhaseKey(clone.phase))}</p>
          </div>
        </Match>
        <Match when={clone.step === "failed" && clone.failure?.auth === true}>{authCard()}</Match>
        <Match when={clone.step === "failed"}>
          <div class="add-state add-card" role="alert">
            <Icon name="alert-circle" />
            <b>{i18n.t("addProject.clone.failedTitle")}</b>
            <Show when={clone.failure}>{(failure) => <p class="add-error-text">{failureText(failure())}</p>}</Show>
          </div>
        </Match>
        <Match when={true}>
          <div class="add-search">
            <Icon name="search" />
            <input
              type="search"
              class="add-search-input"
              ref={(element) => {
                searchInput = element;
              }}
              role="combobox"
              aria-label={i18n.t("addProject.clone.searchLabel")}
              aria-expanded={options().length > 0 ? "true" : "false"}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={options().length > 0 ? optionId(active()) : undefined}
              placeholder={i18n.t("addProject.clone.searchPlaceholder")}
              autocomplete="off"
              spellcheck={false}
              value={query()}
              onInput={(event) => {
                // Typing moves the selection back to the first row.
                setQuery(event.currentTarget.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
            />
          </div>

          <div class="add-body" aria-busy={list.status === "loading" ? "true" : "false"}>
            <Show when={options().some((option) => option.direct) || list.status === "ready"} fallback={listState()}>
              <Show when={options().length > 0} fallback={listState()}>
                <div id={listId} class="add-list" role="listbox" aria-label={i18n.t("addProject.clone.listLabel")}>
                  <For each={options()} keyed={(option) => option.repo}>
                    {(option, index) => (
                      // biome-ignore lint/a11y/useKeyWithClickEvents: the combobox input handles the keyboard.
                      <div
                        id={optionId(index())}
                        class={["add-item", { selected: active() === index() }]}
                        role="option"
                        tabindex={-1}
                        aria-selected={active() === index() ? "true" : "false"}
                        data-repo={option().repo}
                        onPointerMove={() => {
                          if (active() !== index()) setActive(index());
                        }}
                        onClick={() => {
                          setActive(index());
                          searchInput?.focus();
                        }}
                        onDblClick={() => void start(option())}
                      >
                        <Icon name={option().direct ? "link" : "brand-github"} />
                        <span class="add-text">
                          <span class="add-title">
                            {option().direct
                              ? i18n.t("addProject.clone.direct", { repo: option().repo })
                              : option().repo}
                          </span>
                          <Show when={option().direct}>
                            <span class="add-meta">{i18n.t("addProject.clone.directMeta")}</span>
                          </Show>
                        </span>
                        <Show when={option().private}>
                          <Badge>{i18n.t("addProject.clone.private")}</Badge>
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          </div>

          <Input
            class="add-path"
            mono
            label={i18n.t("addProject.clone.destLabel")}
            value={parentDir()}
            autocomplete="off"
            spellcheck={false}
            help={
              destination() === undefined
                ? undefined
                : i18n.t("addProject.clone.destHelp", { path: destination() ?? "" })
            }
            onInput={(event) => setParentDir(event.currentTarget.value)}
            trailing={
              <Show when={props.pickFolder !== undefined}>
                <Button size="sm" onClick={() => void changeDestination()}>
                  {i18n.t("addProject.clone.change")}
                </Button>
              </Show>
            }
          />
          <p class="add-keys" aria-hidden="true">
            {i18n.t("addProject.clone.keys")}
          </p>
        </Match>
      </Switch>
    </Dialog>
  );

  function authCard(): JSX.Element {
    return (
      <div class="add-state add-card" role="alert">
        <Icon name="key" />
        <b>{i18n.t("addProject.clone.authTitle")}</b>
        <p>{i18n.t("addProject.clone.authText")}</p>
        <Button
          variant="primary"
          size="sm"
          onClick={() => {
            reset();
            props.onClose();
            props.onConnect();
          }}
        >
          {i18n.t("addProject.clone.authAction")}
        </Button>
      </div>
    );
  }

  function listState(): JSX.Element {
    return (
      <Switch>
        <Match when={list.status === "loading"}>
          <div class="add-state" role="status">
            <Spinner />
            <span>{i18n.t("addProject.clone.loading")}</span>
          </div>
        </Match>
        <Match when={list.status === "failed" && list.failure?.auth === true}>{authCard()}</Match>
        <Match when={list.status === "failed"}>
          <div class="add-state add-card" role="alert">
            <Icon name="alert-circle" />
            <b>{i18n.t("addProject.clone.listFailed")}</b>
            <Show when={list.failure}>{(failure) => <p>{failureText(failure())}</p>}</Show>
            <Button size="sm" onClick={() => void loadRepos(wantedOwner())}>
              {i18n.t("addProject.clone.retry")}
            </Button>
          </div>
        </Match>
        <Match when={true}>
          <div class="add-state" role="status">
            <Show when={query().trim() !== ""} fallback={i18n.t("addProject.clone.empty")}>
              {i18n.t("addProject.clone.noResults", { query: query().trim() })}
            </Show>
          </div>
        </Match>
      </Switch>
    );
  }
}
