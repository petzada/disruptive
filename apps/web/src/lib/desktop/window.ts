/**
 * The bits of the desktop shell the UI drives: window controls of the custom title bar and the
 * tray labels. Everything is a no-op outside Tauri (the browser has no window to control).
 */
import { DesktopCommand } from "@disruptive/desktop";

import { isTauri, loadTauriBridge } from "../ade/source.ts";

export interface WindowControls {
  readonly minimize: () => Promise<void>;
  readonly toggleMaximize: () => Promise<void>;
  readonly close: () => Promise<void>;
  readonly isMaximized: () => Promise<boolean>;
  /** Calls `listener` on every resize (maximize and restore included). Returns the unsubscribe. */
  readonly onResized: (listener: () => void) => () => void;
}

/** Controls of the current window, or `undefined` outside Tauri. Loads `@tauri-apps/api/window` lazily. */
export function windowControls(): WindowControls | undefined {
  if (!isTauri()) return undefined;
  const current = async () => (await import("@tauri-apps/api/window")).getCurrentWindow();
  return {
    minimize: async () => (await current()).minimize(),
    toggleMaximize: async () => (await current()).toggleMaximize(),
    close: async () => (await current()).close(),
    isMaximized: async () => (await current()).isMaximized(),
    onResized: (listener) => {
      let stopped = false;
      let unlisten: (() => void) | undefined;
      void current()
        .then((win) => win.onResized(() => listener()))
        .then((stop) => {
          if (stopped) stop();
          else unlisten = stop;
        });
      return () => {
        stopped = true;
        unlisten?.();
      };
    },
  };
}

export interface TrayLabels {
  readonly open: string;
  readonly quit: string;
  /** Body of the notification shown the first time closing the window hides it in the tray. */
  readonly hidden: string;
}

/** Sends the translated tray texts to the shell (`tray_set_labels`). No-op outside Tauri. */
export async function setTrayLabels(labels: TrayLabels): Promise<void> {
  if (!isTauri()) return;
  const tauri = await loadTauriBridge();
  await tauri.invoke<void>(DesktopCommand.traySetLabels, {
    open: labels.open,
    quit: labels.quit,
    hidden: labels.hidden,
  });
}
