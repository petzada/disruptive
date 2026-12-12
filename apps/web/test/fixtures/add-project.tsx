import type { CloneProgress, DetectedProject, GitHubRepo, Project } from "@disruptive/contracts";
import { I18nProvider } from "@disruptive/i18n";
import { createSignal } from "solid-js";

import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import type { AddProjectApi } from "../../src/lib/projects/add.ts";
import {
  type AddProject,
  AddProjectNotice,
  type AddProjectOptions,
  createAddProject,
} from "../../src/shell/sidebar/add/AddProjectDialogs.tsx";
import { CloneDialog } from "../../src/shell/sidebar/add/CloneDialog.tsx";
import { DetectDialog } from "../../src/shell/sidebar/add/DetectDialog.tsx";
import { OpenFolderDialog } from "../../src/shell/sidebar/add/OpenFolderDialog.tsx";

export const repo = (fullName: string, over: Partial<GitHubRepo> = {}): GitHubRepo => ({
  fullName,
  private: false,
  updatedAt: "2026-12-01T00:00:00Z",
  ...over,
});

export const project = (name: string, over: Partial<Project> = {}): Project => ({
  id: `id-${name}`,
  name,
  path: `C:\\dev\\${name}`,
  defaultBranch: "main",
  pinned: false,
  collapsed: false,
  permissionModeDefault: "auto",
  lastActivityAt: "2026-12-01T00:00:00Z",
  createdAt: "2026-12-01T00:00:00Z",
  ...over,
});

export const detected = (name: string): DetectedProject => ({ path: `C:\\Users\\m\\Documents\\${name}`, name });

/** An `AddProjectApi` that records calls; `emit` sends a `clone.progress`. Override any method. */
export function fakeApi(over: Partial<AddProjectApi> = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const listeners = new Set<(progress: CloneProgress) => void>();
  const record =
    <A extends unknown[], R>(method: string, fn: (...args: A) => R) =>
    (...args: A): R => {
      calls.push({ method, args });
      return fn(...args);
    };
  const api: AddProjectApi = {
    addFolder: record(
      "addFolder",
      over.addFolder ?? (async (path: string) => project(path.split("\\").at(-1) ?? path)),
    ),
    listRepos: record(
      "listRepos",
      over.listRepos ?? (async () => [repo("petzada/disruptive"), repo("marct-tecnologia/site")]),
    ),
    clone: record("clone", over.clone ?? (async (repoName: string) => project(repoName.split("/").at(-1) ?? repoName))),
    cancelClone: record("cancelClone", over.cancelClone ?? (async () => true)),
    detect: record("detect", over.detect ?? (async () => [])),
    defaults: record("defaults", over.defaults ?? (async () => ({ cloneDir: "C:\\dev", detectRoots: ["C:\\dev"] }))),
    onCloneProgress: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    api,
    calls,
    callsOf: (method: string) => calls.filter((call) => call.method === method).map((call) => call.args),
    emit: (progress: CloneProgress) => {
      for (const listener of listeners) listener(progress);
    },
  };
}

export function mountClone(api: AddProjectApi) {
  const [open, setOpen] = createSignal(true);
  const cloned: Project[] = [];
  let connected = 0;
  const mounted = mount(() => (
    <I18nProvider locale="pt-BR">
      <CloneDialog
        open={open()}
        onClose={() => setOpen(false)}
        api={api}
        debounceMs={5}
        onCloned={(value) => cloned.push(value)}
        onConnect={() => {
          connected++;
        }}
      />
    </I18nProvider>
  ));
  return { ...mounted, open, cloned, connected: () => connected };
}

export function mountDetect(api: AddProjectApi) {
  const [open, setOpen] = createSignal(true);
  const added: Project[] = [];
  const done: Project[][] = [];
  const mounted = mount(() => (
    <I18nProvider locale="pt-BR">
      <DetectDialog
        open={open()}
        onClose={() => setOpen(false)}
        api={api}
        onAdded={(value) => added.push(value)}
        onDone={(values) => done.push([...values])}
      />
    </I18nProvider>
  ));
  return { ...mounted, open, added, done };
}

/** The controller with the path dialog and the notice, over a fake api and a fake drop source. */
export function mountOpenFolder(api: AddProjectApi, options: Partial<AddProjectOptions> = {}) {
  const added: Project[] = [];
  let drop: ((paths: ReadonlyArray<string>) => void) | undefined;
  let over: (() => void) | undefined;
  let controller: AddProject | undefined;
  const mounted = mount(() => {
    const add = createAddProject({
      api: () => api,
      onAdded: (value) => added.push(value),
      native: false,
      pickFolder: async () => null,
      pickerTitle: () => "Escolha",
      onDrop: (handlers) => {
        drop = handlers.onDrop;
        over = handlers.onOver;
        return () => {};
      },
      ...options,
    });
    controller = add;
    return (
      <I18nProvider locale="pt-BR">
        <AddProjectNotice add={add} />
        <OpenFolderDialog open={add.dialog() === "openFolder"} onClose={add.close} add={add.addPath} />
      </I18nProvider>
    );
  });
  const get = () => {
    if (controller === undefined) throw new Error("not mounted");
    return controller;
  };
  return {
    ...mounted,
    added,
    controller: get,
    drop: (paths: ReadonlyArray<string>) => drop?.(paths),
    dragOver: () => over?.(),
  };
}
