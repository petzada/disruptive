/**
 * "+ Projeto" (spec m1/01). `createAddProject` holds the state: which dialog is open, the notice under
 * the projects title, the drop target while a folder is dragged over the window, and the ways a folder
 * gets added (the native picker, the path field, dropping). The components put it on screen: the three
 * dialogs, the notice and the drop target.
 */
import type { Project } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, IconButton } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { type Accessor, createSignal, onCleanup, Show } from "solid-js";
import { type AddProjectApi, baseName } from "../../../lib/projects/add.ts";
import { onFolderDrop } from "../../../lib/projects/native.ts";
import { type Failure, failureOf } from "../../../lib/projects/store.ts";
import { CloneDialog } from "./CloneDialog.tsx";
import { DetectDialog } from "./DetectDialog.tsx";
import { OpenFolderDialog } from "./OpenFolderDialog.tsx";

export type AddDialog = "openFolder" | "clone" | "detect";

/** A notice to show: an i18n key and its variables. `error` is announced as an alert. */
export interface AddNotice {
  readonly tone: "info" | "error";
  readonly key: string;
  readonly vars: Readonly<Record<string, string | number>>;
}

export interface AddProjectOptions {
  /** `undefined` without a server (web dev without `VITE_ADE_URL`). */
  readonly api: Accessor<AddProjectApi | undefined>;
  /** The projects store's `added`: the project shows up before its event arrives. */
  readonly onAdded: (project: Project) => void;
  /** Inside Tauri: the native folder picker. Outside, the path dialog. */
  readonly native: boolean;
  readonly pickFolder: (options: { readonly title: string }) => Promise<string | null>;
  /** Title of the native picker, already translated. */
  readonly pickerTitle: Accessor<string>;
  /** Follows folders dropped on the window. Default: Tauri's drag-and-drop event. */
  readonly onDrop?: typeof onFolderDrop;
}

export interface AddProject {
  readonly dialog: Accessor<AddDialog | undefined>;
  readonly close: () => void;
  readonly notice: Accessor<AddNotice | undefined>;
  readonly dismissNotice: () => void;
  /** A folder is being dragged over the window. */
  readonly dragging: Accessor<boolean>;
  readonly openFolder: () => void;
  readonly cloneFromGitHub: () => void;
  readonly detectRepositories: () => void;
  /** `project.addFolder`; announces the result. Resolves with the failure, if any. */
  readonly addPath: (path: string) => Promise<Failure | undefined>;
  /** Adds dropped paths one by one; what is not a folder is listed in one notice. */
  readonly addPaths: (paths: ReadonlyArray<string>) => Promise<void>;
  /** A dialog added projects: announce how many. */
  readonly announceAdded: (projects: ReadonlyArray<Project>) => void;
}

const tagOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "_tag" in error ? (error as { _tag: unknown })._tag : undefined;

const noServer: Failure = { key: "addProject.noServer", vars: {} };

export function createAddProject(options: AddProjectOptions): AddProject {
  const [dialog, setDialog] = createSignal<AddDialog | undefined>(undefined);
  const [notice, setNotice] = createSignal<AddNotice | undefined>(undefined);
  const [dragging, setDragging] = createSignal(false);

  /** After the menu that asked for it has closed (and given focus back), so the dialog keeps the focus. */
  const show = (which: AddDialog) => setTimeout(() => setDialog(which), 0);

  const announceAdded = (projects: ReadonlyArray<Project>) => {
    const [only] = projects;
    if (projects.length === 1 && only !== undefined) {
      setNotice({
        tone: "info",
        key: only.defaultBranch === undefined ? "addProject.addedNoGit" : "addProject.added",
        vars: { name: only.name },
      });
    } else if (projects.length > 1) {
      setNotice({ tone: "info", key: "addProject.addedMany", vars: { count: projects.length } });
    }
  };

  const add = async (path: string): Promise<{ project?: Project; failure?: Failure; tag?: unknown }> => {
    const api = options.api();
    if (api === undefined) return { failure: noServer };
    try {
      const project = await api.addFolder(path);
      options.onAdded(project);
      return { project };
    } catch (error) {
      return { failure: failureOf(error), tag: tagOf(error) };
    }
  };

  const addPath = async (path: string) => {
    const result = await add(path);
    if (result.project !== undefined) announceAdded([result.project]);
    return result.failure;
  };

  const addPaths = async (paths: ReadonlyArray<string>) => {
    const added: Project[] = [];
    const notFolders: string[] = [];
    let failure: Failure | undefined;
    for (const path of paths) {
      const result = await add(path);
      if (result.project !== undefined) added.push(result.project);
      else if (result.tag === "NotAFolder") notFolders.push(baseName(path));
      else failure ??= result.failure;
    }
    if (failure !== undefined) setNotice({ tone: "error", ...failure });
    else if (notFolders.length > 0) {
      setNotice({
        tone: "error",
        key: "addProject.notFolders",
        vars: { count: notFolders.length, names: notFolders.join(", ") },
      });
    } else announceAdded(added);
  };

  const openFolder = () => {
    if (!options.native) {
      show("openFolder");
      return;
    }
    void options.pickFolder({ title: options.pickerTitle() }).then(
      async (path) => {
        if (path === null) return;
        const failure = await addPath(path);
        if (failure !== undefined) setNotice({ tone: "error", ...failure });
      },
      (error: unknown) => setNotice({ tone: "error", ...failureOf(error) }),
    );
  };

  const stop = (options.onDrop ?? onFolderDrop)({
    onOver: () => setDragging(true),
    onLeave: () => setDragging(false),
    onDrop: (paths) => void addPaths(paths),
  });
  onCleanup(stop);

  return {
    dialog,
    close: () => setDialog(undefined),
    notice,
    dismissNotice: () => setNotice(undefined),
    dragging,
    openFolder,
    cloneFromGitHub: () => show("clone"),
    detectRepositories: () => show("detect"),
    addPath,
    addPaths,
    announceAdded,
  };
}

export interface AddProjectDialogsProps {
  readonly add: AddProject;
  readonly api: AddProjectApi | undefined;
  readonly onAdded: (project: Project) => void;
  readonly onConnectGitHub: () => void;
  readonly pickFolder?:
    | ((options: { readonly title: string; readonly defaultPath?: string }) => Promise<string | null>)
    | undefined;
}

export function AddProjectDialogs(props: AddProjectDialogsProps): JSX.Element {
  return (
    <>
      <OpenFolderDialog open={props.add.dialog() === "openFolder"} onClose={props.add.close} add={props.add.addPath} />
      <Show when={props.api}>
        {(api) => (
          <>
            <CloneDialog
              open={props.add.dialog() === "clone"}
              onClose={props.add.close}
              api={api()}
              onCloned={(project) => {
                props.onAdded(project);
                props.add.announceAdded([project]);
              }}
              onConnect={props.onConnectGitHub}
              pickFolder={props.pickFolder}
            />
            <DetectDialog
              open={props.add.dialog() === "detect"}
              onClose={props.add.close}
              api={api()}
              onAdded={props.onAdded}
              onDone={props.add.announceAdded}
            />
          </>
        )}
      </Show>
    </>
  );
}

/** The result of the last addition, under the projects title. Errors are alerts; the rest, a status. */
export function AddProjectNotice(props: { readonly add: AddProject }): JSX.Element {
  const i18n = useI18n();
  return (
    <Show when={props.add.notice()}>
      {(notice) => (
        <div
          class={["sb-alert", { "sb-notice": notice().tone === "info" }]}
          role={notice().tone === "error" ? "alert" : "status"}
        >
          <Icon name={notice().tone === "error" ? "alert-circle" : "circle-check"} />
          <span class="sb-alert-text">{i18n.t(notice().key as TranslationKey, notice().vars)}</span>
          <IconButton size="sm" icon="x" label={i18n.t("sidebar.dismiss")} onClick={props.add.dismissNotice} />
        </div>
      )}
    </Show>
  );
}

/** Covers the window while a folder is dragged over it (desktop only: the browser gives no paths). */
export function DropOverlay(props: { readonly add: AddProject }): JSX.Element {
  const i18n = useI18n();
  return (
    <Show when={props.add.dragging()}>
      <div class="add-drop" aria-hidden="true">
        <div class="add-drop-card">
          <Icon name="folder-plus" />
          <b>{i18n.t("addProject.dropTitle")}</b>
          <span>{i18n.t("addProject.dropText")}</span>
        </div>
      </div>
    </Show>
  );
}
