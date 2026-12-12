/**
 * One terminal: the ghostty surface (canvas + hidden textarea) bound to a server terminal. The
 * surface is created once and lives while the tab exists; hiding a tab only pauses its drawing, so
 * switching tabs (or threads) never loses what was on screen.
 *
 * Input, IME, selection, links and scroll are the surface's (ported from T3 Code); this wrapper
 * wires it to the store (`write`, `resize`, output), the theme, focus and the context menu.
 */
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { activateTerminalLink, canActivateTerminalLink } from "../lib/terminal/open.ts";
import { isAppShortcut } from "../lib/terminal/shortcuts.ts";
import { useTerminals } from "../lib/terminal/store.ts";
import type { TerminalTheme } from "../lib/terminal/theme.ts";
import { type GhosttyTerminalLabels, GhosttyTerminalSurface } from "./ghostty/surface.ts";

/** Font size of the terminal, in px (design: `.tbody` of screen 15). */
export const TERMINAL_FONT_SIZE = 13;

export interface TerminalControls {
  readonly focus: () => void;
  /** Sends Ctrl+C to the shell ("Parar o processo"). */
  readonly interrupt: () => void;
}

export interface TerminalViewProps {
  readonly terminalId: string;
  readonly cwd: string;
  /** The selected tab: drawn and focusable. Hidden tabs keep their state. */
  readonly active: boolean;
  readonly theme: TerminalTheme;
  readonly fontFamily: string;
  readonly labels: GhosttyTerminalLabels;
  /** Shown when the WASM fails to load. */
  readonly loadFailedText: string;
  readonly controls?: (controls: TerminalControls) => void;
}

export function TerminalView(props: TerminalViewProps): JSX.Element {
  const terminals = useTerminals();
  const [failed, setFailed] = createSignal(false);
  let mount: HTMLDivElement | undefined;
  let surface: GhosttyTerminalSurface | undefined;

  props.controls?.({
    focus: () => surface?.focus(),
    interrupt: () => {
      terminals.write(props.terminalId, "\x03");
      surface?.focus();
    },
  });

  // Right click: copies the selection when there is one, else pastes (as Windows Terminal does).
  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    const current = surface;
    if (current === undefined) return;
    const selection = current.getSelection();
    if (selection.length > 0) {
      void navigator.clipboard?.writeText(selection).then(
        () => current.clearSelection(),
        () => {},
      );
      return;
    }
    const clipboard = navigator.clipboard;
    if (typeof clipboard?.readText === "function") void current.pasteFromClipboard(() => clipboard.readText());
  };

  onSettled(() => {
    const element = mount;
    if (element === undefined) return;
    const id = props.terminalId;
    let disposed = false;
    let detach: (() => void) | undefined;
    GhosttyTerminalSurface.create(element, {
      theme: props.theme,
      labels: props.labels,
      font: { family: props.fontFamily, size: TERMINAL_FONT_SIZE },
      visible: props.active,
      onData: (data) => terminals.write(id, data),
      onBinary: (data) => terminals.write(id, data),
      onReply: (data) => terminals.write(id, data),
      onResize: (cols, rows) => terminals.resize(id, cols, rows),
      onSelectionChange: () => {},
      beforeKey: (event) => !isAppShortcut(event),
      onLinkActivate: (text) => {
        activateTerminalLink(text, props.cwd);
      },
      canActivateLink: canActivateTerminalLink,
      onContextMenu,
    }).then(
      (created) => {
        if (disposed) {
          created.dispose();
          return;
        }
        surface = created;
        detach = terminals.attach(id, (data) => created.write(data));
        if (props.active) created.focus();
      },
      () => setFailed(true),
    );
    return () => {
      disposed = true;
      detach?.();
      surface?.dispose();
      surface = undefined;
    };
  });

  createEffect(
    () => props.active,
    (active) => {
      surface?.setVisible(active);
      if (active) surface?.focus();
    },
  );
  createEffect(
    () => props.theme,
    (theme) => surface?.setTheme(theme),
  );
  createEffect(
    () => ({ input: props.labels.input, scrollbar: props.labels.scrollbar }),
    (labels) => surface?.setLabels(labels),
  );

  return (
    <div class="terminal-view" hidden={!props.active}>
      <Show when={failed()}>
        <p class="terminal-failed" role="alert">
          {props.loadFailedText}
        </p>
      </Show>
      <div class="terminal-mount" ref={(element) => (mount = element)} />
    </div>
  );
}
