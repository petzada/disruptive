/**
 * The desktop bits of "+ Projeto": the native folder picker (`@tauri-apps/plugin-dialog`) and the
 * folders dropped on the window (the webview's drag-and-drop event, which carries the paths). Both
 * load Tauri lazily and do nothing outside it: the browser has no paths to give.
 */
import { isTauri } from "../ade/source.ts";

/** Whether the native picker exists (inside Tauri). Without it, the UI asks for the path in a field. */
export function hasNativeFolderPicker(): boolean {
  return isTauri();
}

/** The native "choose a folder" dialog. `null` when the user cancels. Rejects outside Tauri. */
export async function pickFolder(options: {
  readonly title: string;
  readonly defaultPath?: string;
}): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    directory: true,
    multiple: false,
    title: options.title,
    ...(options.defaultPath === undefined ? {} : { defaultPath: options.defaultPath }),
  });
  return typeof picked === "string" ? picked : null;
}

export interface FolderDropHandlers {
  /** Something is being dragged over the window (show the drop target). */
  readonly onOver: () => void;
  /** It left, or was dropped. */
  readonly onLeave: () => void;
  readonly onDrop: (paths: ReadonlyArray<string>) => void;
}

/** Follows drag-and-drop of files and folders on the window. No-op outside Tauri. Returns the unsubscribe. */
export function onFolderDrop(handlers: FolderDropHandlers): () => void {
  if (!isTauri()) return () => {};
  let stopped = false;
  let unlisten: (() => void) | undefined;
  void import("@tauri-apps/api/webview")
    .then(({ getCurrentWebview }) =>
      getCurrentWebview().onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") handlers.onOver();
        else if (payload.type === "leave") handlers.onLeave();
        else {
          handlers.onLeave();
          handlers.onDrop(payload.paths);
        }
      }),
    )
    .then(
      (stop) => {
        if (stopped) stop();
        else unlisten = stop;
      },
      () => {
        // No webview API (should not happen inside Tauri): dropping just does nothing.
      },
    );
  return () => {
    stopped = true;
    unlisten?.();
  };
}
