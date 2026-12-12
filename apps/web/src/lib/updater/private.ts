/**
 * Updater over the private repository (issue #139): the desktop shell carries a read-only token,
 * compiled into the Rust side, and does the check and the download itself. The token never comes
 * to the webview; here we only call the shell's commands and wrap the result as an `UpdateHandle`,
 * so the state machine (`machine.ts`) stays the same.
 */
import { DesktopCommand, type UpdateMetadata } from "@disruptive/desktop";

import type { UpdateDownloadEvent, UpdateHandle } from "./machine.ts";

/** `invoke` of `@tauri-apps/api/core`, injected so tests can fake the shell. */
export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** Builds the `Channel` the shell streams the download events through. */
export type ChannelFactory = (onMessage: (event: UpdateDownloadEvent) => void) => unknown;

/** Whether this build updates over the private repository. An old shell without the command: no. */
export async function privateUpdaterEnabled(invoke: Invoke): Promise<boolean> {
  try {
    return (await invoke<boolean>(DesktopCommand.updaterPrivate)) === true;
  } catch {
    return false;
  }
}

/** Checks through the shell. `null` when the app is up to date. */
export async function checkPrivate(invoke: Invoke, channel: ChannelFactory): Promise<UpdateHandle | null> {
  const metadata = await invoke<UpdateMetadata | null>(DesktopCommand.updaterCheck);
  if (metadata === null || metadata === undefined) return null;
  return {
    version: metadata.version,
    currentVersion: metadata.currentVersion,
    date: metadata.date ?? undefined,
    body: metadata.body ?? undefined,
    async download(onEvent) {
      await invoke<void>(DesktopCommand.updaterDownload, {
        onEvent: channel((event) => onEvent?.(event)),
      });
    },
    async install() {
      await invoke<void>(DesktopCommand.updaterInstall);
    },
    async close() {
      await invoke<void>(DesktopCommand.updaterClose);
    },
  };
}
