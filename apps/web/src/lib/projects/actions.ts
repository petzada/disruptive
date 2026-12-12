/**
 * Extension points of the sidebar. The three ways to add a project ("+ Projeto": spec m1/01, 1.1.3)
 * have built-in dialogs (`shell/sidebar/add/`); an action given here replaces the built-in one.
 * "Abrir pasta no Explorer" has none yet: left undefined, it shows up disabled with "em breve".
 * Provide them with `<ProjectActionsContext value={...}>` above the shell.
 */
import { createContext, useContext } from "solid-js";

export interface ProjectActions {
  /** "Abrir pasta": the native folder picker of Tauri, then `project.addFolder`. */
  readonly openFolder?: (() => void) | undefined;
  /** "Clonar do GitHub": the dialog that lists the repositories and runs `project.clone`. */
  readonly cloneFromGitHub?: (() => void) | undefined;
  /** "Detectar repositórios": the dialog over `project.detect`. */
  readonly detectRepositories?: (() => void) | undefined;
  /** "Abrir pasta no Explorer": opens `path` in the system's file manager. */
  readonly revealFolder?: ((path: string) => void) | undefined;
}

/** Nothing overridden: the built-in add-project dialogs, and no "Abrir pasta no Explorer" (no opener command yet). */
export const NO_PROJECT_ACTIONS: ProjectActions = {};

export const ProjectActionsContext = createContext<ProjectActions>(NO_PROJECT_ACTIONS);

export function useProjectActions(): ProjectActions {
  return useContext(ProjectActionsContext);
}
