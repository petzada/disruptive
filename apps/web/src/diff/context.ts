/**
 * What the pieces of the diff screen share: the controller (data and server actions) and the UI state
 * of the screen (selected file, collapsed files and folders, line selection, the open comment box).
 */
import { createContext, type Store, useContext } from "solid-js";
import type { DiffLayout } from "../lib/diff/prefs.ts";
import type { DiffController } from "../lib/diff/store.ts";

/** Lines picked in one file: `anchor` is where the selection started, `focus` the line with the cursor. */
export interface LineSelection {
  path: string;
  anchor: number;
  focus: number;
}

export interface DiffUiState {
  /** File highlighted in the list (the one J/K and V act on). */
  selected: string | undefined;
  /** Collapsed folders of the list. */
  collapsedFolders: string[];
  /** Explicit open/closed per file; without one, a file marked "Visto" starts collapsed. */
  collapsedFiles: Record<string, boolean>;
  layout: DiffLayout;
  wrap: boolean;
  selection: LineSelection | undefined;
  /** The comment box is open for the current selection. */
  composing: boolean;
  /** Path waiting for the "Descartar" confirmation. */
  discarding: string | undefined;
  /** Polite announcement (comments sent, path copied). */
  announcement: string;
}

export interface DiffScreen {
  readonly controller: DiffController;
  readonly ui: Store<DiffUiState>;
  readonly setUi: (update: (draft: DiffUiState) => void) => void;
  readonly isCollapsed: (path: string) => boolean;
  readonly toggleCollapsed: (path: string) => void;
  /** Selects a file and scrolls the diff to it. */
  readonly revealFile: (path: string) => void;
  /** Registers the section of a file (for `revealFile`). */
  readonly registerSection: (path: string, element: HTMLElement | undefined) => void;
  readonly openComposer: () => void;
  /** "Abrir no editor" (the Files screen, spec m1/06), at `line` of the new file. Absent without it. */
  readonly openFile?: ((path: string, line?: number) => void) | undefined;
}

export const DiffScreenContext = createContext<DiffScreen>();

export function useDiffScreen(): DiffScreen {
  try {
    return useContext(DiffScreenContext);
  } catch (cause) {
    throw new Error("useDiffScreen() must be called inside the diff screen.", { cause });
  }
}
