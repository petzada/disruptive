/**
 * "+ Projeto" (spec m1/01): what the three dialogs need without UI. The RPC surface they use
 * (`AddProjectApi`, built from the ade client by `addProjectApi` and faked in tests), the reading of
 * what was typed in "Clonar do GitHub", the repository filter and the progress labels.
 */
import type { CloneProgress, DetectedProject, GitHubRepo, Project, ProjectDefaults } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";

/** What the add-project dialogs call. Each one rejects with the RPC error. */
export interface AddProjectApi {
  readonly addFolder: (path: string) => Promise<Project>;
  /** Without `owner`: the default owners (`petzada` and `marct-tecnologia`). */
  readonly listRepos: (owner?: string) => Promise<ReadonlyArray<GitHubRepo>>;
  readonly clone: (repo: string, parentDir: string) => Promise<Project>;
  readonly cancelClone: (repo: string) => Promise<boolean>;
  readonly detect: () => Promise<ReadonlyArray<DetectedProject>>;
  readonly defaults: () => Promise<ProjectDefaults>;
  /** `clone.progress` events. Returns the unsubscribe. */
  readonly onCloneProgress: (listener: (progress: CloneProgress) => void) => () => void;
}

/** The api over a connected client; `onCloneProgress` comes from the projects store, which follows the events. */
export function addProjectApi(
  client: Pick<AdeClient, "run">,
  onCloneProgress: AddProjectApi["onCloneProgress"],
): AddProjectApi {
  return {
    addFolder: (path) => client.run((rpc) => rpc["project.addFolder"]({ path })),
    listRepos: (owner) => client.run((rpc) => rpc["github.listRepos"](owner === undefined ? {} : { owner })),
    clone: (repo, parentDir) => client.run((rpc) => rpc["project.clone"]({ repo, parentDir })),
    cancelClone: (repo) => client.run((rpc) => rpc["project.cancelClone"]({ repo })).then((result) => result.cancelled),
    detect: () => client.run((rpc) => rpc["project.detect"]({})),
    defaults: () => client.run((rpc) => rpc["project.defaults"]({})),
    onCloneProgress,
  };
}

const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const SHORTHAND = new RegExp(`^${OWNER}/[A-Za-z0-9._-]{1,100}$`);
const OWNER_PREFIX = new RegExp(`^(${OWNER})/([A-Za-z0-9._-]*)$`);
const URL_LIKE = /^(https?|ssh|git\+ssh|ssh\+git|file):\/\/\S+$|^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?!\/\/)\S+$/i;

/**
 * What the "Clonar do GitHub" field holds:
 * - `url`: a clone URL, cloned as typed;
 * - `owner`: `dono/` or `dono/parte` (lists that owner's repositories, filtered by `filter`);
 * - `filter`: anything else filters the list.
 */
export type RepoQuery =
  | { readonly kind: "url"; readonly repo: string }
  | { readonly kind: "owner"; readonly owner: string; readonly filter: string }
  | { readonly kind: "filter"; readonly filter: string };

export function readRepoQuery(text: string): RepoQuery {
  const trimmed = text.trim();
  if (URL_LIKE.test(trimmed)) return { kind: "url", repo: trimmed };
  const owner = OWNER_PREFIX.exec(trimmed);
  if (owner) return { kind: "owner", owner: owner[1] ?? "", filter: owner[2] ?? "" };
  return { kind: "filter", filter: trimmed };
}

/** True for `owner/name` (cloned from GitHub as typed, even when it is not in the list). */
export function isRepoShorthand(text: string): boolean {
  return SHORTHAND.test(text.trim());
}

/** Repositories whose `owner/name` contains `filter` (case-insensitive), in the given order. */
export function filterRepos(repos: ReadonlyArray<GitHubRepo>, filter: string): ReadonlyArray<GitHubRepo> {
  const needle = filter.trim().toLowerCase();
  if (needle === "") return repos;
  return repos.filter((repo) => repo.fullName.toLowerCase().includes(needle));
}

/** Folder name a clone of `repo` gets (last segment, without `.git`). */
export function cloneFolderName(repo: string): string {
  const path = repo
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/[/\\]+$/, "");
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf(":"), path.lastIndexOf("\\"));
  return path.slice(cut + 1).replace(/\.git$/i, "");
}

/** `parent` + `name` with the separator `parent` already uses (`\` on Windows paths). */
export function joinPath(parent: string, name: string): string {
  const trimmed = parent.trim().replace(/[/\\]+$/, "");
  const separator = trimmed.includes("\\") || /^[A-Za-z]:$/.test(trimmed) ? "\\" : "/";
  return `${trimmed}${separator}${name}`;
}

/** Last segment of a path (for the detect list and notices). */
export function baseName(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "");
  return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1) || trimmed;
}

/** i18n key of a clone phase (`addProject.clone.phase.*`). */
export function clonePhaseKey(phase: CloneProgress["phase"]): `addProject.clone.phase.${CloneProgress["phase"]}` {
  return `addProject.clone.phase.${phase}`;
}
