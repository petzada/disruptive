/**
 * Extension points of the sidebar for what needs the desktop shell or a dialog that is not here yet:
 * the three ways to add a project ("+ Projeto": spec m1/01, issue 1.1.3) and "Abrir pasta no
 * Explorer". An action left undefined shows up disabled with "em breve". Provide them with
 * `<ProjectActionsContext value={...}>` above the shell.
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

/** None of them exists yet in M1 (1.1.3 brings the dialogs; the shell has no opener command). */
export const NO_PROJECT_ACTIONS: ProjectActions = {};

export const ProjectActionsContext = createContext<ProjectActions>(NO_PROJECT_ACTIONS);

export function useProjectActions(): ProjectActions {
  return useContext(ProjectActionsContext);
}
