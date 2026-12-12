/**
 * Keyboard shortcuts of the terminal panel (screens 13 and 15): `` Ctrl+` `` opens the panel on
 * the terminal (creating one when there is none) and `` Ctrl+Shift+` `` opens a new terminal. The
 * backquote is matched by its physical key (`Backquote`), so it works with Shift and on layouts
 * where it is a dead key.
 */
import { panelForShortcut } from "../prefs/layout.ts";

export type TerminalShortcut = "focus" | "new";

type KeyLike = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

export function terminalShortcut(event: KeyLike): TerminalShortcut | undefined {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return undefined;
  if (event.code !== "Backquote" && event.key !== "`") return undefined;
  return event.shiftKey ? "new" : "focus";
}

/**
 * Keys the terminal lets through to the app instead of sending to the shell: the panel toggles
 * (Ctrl+B, Ctrl+J, Ctrl+Alt+B), the terminal shortcuts above and Settings (Ctrl+,).
 */
export function isAppShortcut(event: KeyLike): boolean {
  if (panelForShortcut(event) !== undefined) return true;
  if (terminalShortcut(event) !== undefined) return true;
  return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === ",";
}
