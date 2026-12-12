/**
 * "Detectar repositórios" (spec m1/01): `project.detect` over the default roots, then the list with
 * checkboxes, all checked. "Adicionar N projetos" adds the checked ones one by one; those that fail
 * stay in the list with the reason, and the rest leave it. Tab and Space work the checkboxes.
 */
import type { DetectedProject, Project } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Checkbox, Dialog, Icon, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createStore, For, Match, Show, Switch } from "solid-js";

import type { AddProjectApi } from "../../../lib/projects/add.ts";
import { type Failure, failureOf } from "../../../lib/projects/store.ts";

export interface DetectDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly api: AddProjectApi;
  /** Every project added (the store's `added`). */
  readonly onAdded: (project: Project) => void;
  /** When the dialog closes after adding: the projects it added. */
  readonly onDone: (projects: ReadonlyArray<Project>) => void;
}

interface Item {
  readonly repo: DetectedProject;
  checked: boolean;
  failure: Failure | undefined;
}

interface DetectState {
  status: "scanning" | "ready" | "failed" | "adding";
  items: Item[];
  roots: string[];
  failure: Failure | undefined;
}

const initial = (): DetectState => ({ status: "scanning", items: [], roots: [], failure: undefined });

export function DetectDialog(props: DetectDialogProps): JSX.Element {
  const i18n = useI18n();
  const [state, setState] = createStore<DetectState>(initial());
  let generation = 0;

  const scan = async () => {
    const mine = ++generation;
    setState((draft) => {
      draft.status = "scanning";
      draft.failure = undefined;
    });
    void props.api.defaults().then(
      (defaults) => {
        if (mine !== generation) return;
        setState((draft) => {
          draft.roots = [...defaults.detectRoots];
        });
      },
      () => {
        // The description falls back to the generic text.
      },
    );
    try {
      const found = await props.api.detect();
      if (mine !== generation) return;
      setState((draft) => {
        draft.items = found.map((repo) => ({ repo, checked: true, failure: undefined }));
        draft.status = "ready";
      });
    } catch (error) {
      if (mine !== generation) return;
      setState((draft) => {
        draft.status = "failed";
        draft.failure = failureOf(error);
      });
    }
  };

  createEffect(
    () => props.open,
    (open) => {
      if (open) void scan();
      else generation++;
    },
  );

  const checkedCount = createMemo(() => state.items.filter((item) => item.checked).length);

  /** Resets and closes. Writes are read back only after a flush (Solid 2), so no state check here. */
  const finish = () => {
    setState((draft) => {
      Object.assign(draft, initial());
    });
    props.onClose();
  };

  const close = () => {
    if (state.status !== "adding") finish();
  };

  const addChecked = async () => {
    const chosen = state.items.filter((item) => item.checked).map((item) => item.repo.path);
    if (chosen.length === 0) return;
    const unchecked = state.items.length - chosen.length;
    setState((draft) => {
      draft.status = "adding";
    });
    const added: Project[] = [];
    let failed = 0;
    for (const path of chosen) {
      try {
        const project = await props.api.addFolder(path);
        props.onAdded(project);
        added.push(project);
        setState((draft) => {
          draft.items = draft.items.filter((item) => item.repo.path !== path);
        });
      } catch (error) {
        setState((draft) => {
          const item = draft.items.find((candidate) => candidate.repo.path === path);
          if (item !== undefined) item.failure = failureOf(error);
        });
        failed++;
      }
    }
    setState((draft) => {
      draft.status = "ready";
    });
    // Everything listed went in: nothing left to choose.
    if (failed === 0 && unchecked === 0) finish();
    if (added.length > 0) props.onDone(added);
  };

  const setAll = (checked: boolean) =>
    setState((draft) => {
      for (const item of draft.items) item.checked = checked;
    });

  const description = () =>
    state.roots.length === 0
      ? i18n.t("addProject.detect.descriptionDefault")
      : i18n.t("addProject.detect.description", { roots: state.roots.join(", ") });

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      dismissible={state.status !== "adding"}
      class="add-dialog add-detect"
      title={i18n.t("addProject.detect.title")}
      description={description()}
      actions={
        <Show
          when={(state.status === "ready" || state.status === "adding") && state.items.length > 0}
          fallback={<Button onClick={close}>{i18n.t("addProject.detect.close")}</Button>}
        >
          <Button disabled={state.status === "adding"} onClick={close}>
            {i18n.t("addProject.detect.cancel")}
          </Button>
          <Button
            variant="primary"
            icon="folder-plus"
            loading={state.status === "adding"}
            disabled={checkedCount() === 0}
            onClick={() => void addChecked()}
          >
            {checkedCount() === 0
              ? i18n.t("addProject.detect.confirmNone")
              : i18n.t("addProject.detect.confirm", { count: checkedCount() })}
          </Button>
        </Show>
      }
    >
      <div class="add-body" aria-busy={state.status === "scanning" ? "true" : "false"}>
        <Switch>
          <Match when={state.status === "scanning"}>
            <div class="add-state" role="status">
              <Spinner />
              <span>{i18n.t("addProject.detect.scanning")}</span>
            </div>
          </Match>
          <Match when={state.status === "failed"}>
            <div class="add-state add-card" role="alert">
              <Icon name="alert-circle" />
              <b>{i18n.t("addProject.detect.failed")}</b>
              <Show when={state.failure}>
                {(failure) => <p>{i18n.t(failure().key as TranslationKey, failure().vars)}</p>}
              </Show>
              <Button size="sm" onClick={() => void scan()}>
                {i18n.t("addProject.detect.retry")}
              </Button>
            </div>
          </Match>
          <Match when={state.items.length === 0}>
            <div class="add-state add-card" role="status">
              <Icon name="circle-check" />
              <p>{i18n.t("addProject.detect.empty")}</p>
            </div>
          </Match>
          <Match when={true}>
            <div class="add-detect-head">
              <span class="add-meta" aria-live="polite">
                {i18n.t("addProject.detect.selected", { count: checkedCount(), total: state.items.length })}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={state.status === "adding"}
                onClick={() => setAll(checkedCount() < state.items.length)}
              >
                {checkedCount() < state.items.length
                  ? i18n.t("addProject.detect.selectAll")
                  : i18n.t("addProject.detect.selectNone")}
              </Button>
            </div>
            <ul class="add-checklist" aria-label={i18n.t("addProject.detect.listLabel")}>
              <For each={state.items} keyed={(item) => item.repo.path}>
                {(item, index) => (
                  <li class={["add-check", { failed: item().failure !== undefined }]} data-path={item().repo.path}>
                    <Checkbox
                      checked={item().checked}
                      disabled={state.status === "adding"}
                      onChange={(checked) =>
                        setState((draft) => {
                          const target = draft.items[index()];
                          if (target !== undefined) target.checked = checked;
                        })
                      }
                      label={item().repo.name}
                      description={
                        <span class="add-check-detail">
                          <span class="add-check-path">{item().repo.path}</span>
                          <Show when={item().repo.remoteUrl}>
                            {(remote) => <span class="add-check-remote">{remote()}</span>}
                          </Show>
                          <Show when={item().failure}>
                            {(failure) => (
                              <span class="add-check-error">
                                {i18n.t("addProject.detect.itemFailed", {
                                  reason: i18n.t(failure().key as TranslationKey, failure().vars),
                                })}
                              </span>
                            )}
                          </Show>
                        </span>
                      }
                    />
                  </li>
                )}
              </For>
            </ul>
          </Match>
        </Switch>
      </div>
    </Dialog>
  );
}
