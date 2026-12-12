/**
 * Solid binding of the updater (`machine.ts`): one controller for the whole app, created on first
 * use, and `useUpdater()` for the components. Tests hand their own controller through
 * `UpdaterContext`. Also the version of the app shown in Ajustes › Sobre.
 */
import { DesktopCommand } from "@disruptive/desktop";
import { type Accessor, createContext, createSignal, onCleanup, useContext } from "solid-js";

import desktopPackage from "../../../../desktop/package.json";
import { isTauri } from "../ade/source.ts";
import {
  createUpdater,
  type UpdateDownloadEvent,
  type UpdaterController,
  type UpdaterPort,
  type UpdaterState,
} from "./machine.ts";
import { checkPrivate, privateUpdaterEnabled } from "./private.ts";

export * from "./machine.ts";

/**
 * The plugin, imported only inside the desktop app. A check gives up after 30 s. With the private
 * repository (the shell carries the read token), the check and the download go through the shell's
 * own commands instead of the plugin's `check()`.
 */
export function tauriUpdaterPort(): UpdaterPort {
  return {
    async enabled() {
      const { invoke } = await import("@tauri-apps/api/core");
      return (await invoke<boolean>(DesktopCommand.updaterEnabled)) === true;
    },
    async check() {
      const { Channel, invoke } = await import("@tauri-apps/api/core");
      if (await privateUpdaterEnabled(invoke)) {
        return checkPrivate(invoke, (onMessage) => {
          const channel = new Channel<UpdateDownloadEvent>();
          channel.onmessage = onMessage;
          return channel;
        });
      }
      const { check } = await import("@tauri-apps/plugin-updater");
      return check({ timeout: 30_000 });
    },
  };
}

let shared: UpdaterController | undefined;

/** The app's controller: with the plugin inside Tauri, `unavailable` (browser) outside it. */
export function appUpdater(): UpdaterController {
  shared ??= createUpdater(isTauri() ? tauriUpdaterPort() : undefined);
  return shared;
}

/** Optional: without a provider, `useUpdater()` uses the app's controller. */
export const UpdaterContext = createContext<UpdaterController | null>(null);

export interface UpdaterView {
  readonly controller: UpdaterController;
  readonly state: Accessor<UpdaterState>;
}

/** The controller and its state as a signal, for as long as the current owner lives. */
export function useUpdater(): UpdaterView {
  const controller = useContext(UpdaterContext) ?? appUpdater();
  const [state, setState] = createSignal<UpdaterState>(controller.state());
  onCleanup(controller.subscribe((next) => setState(() => next)));
  return { controller, state };
}

/** Version of the app: the desktop shell's, or (in the browser) the one of the desktop package. */
export async function appVersion(): Promise<string> {
  if (isTauri()) {
    try {
      const { getVersion } = await import("@tauri-apps/api/app");
      return await getVersion();
    } catch {
      // Falls back to the package version below.
    }
  }
  return desktopPackage.version;
}
