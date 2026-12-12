/**
 * The CodeMirror 6 editor of the Files tab (spec m1/06 §Arquivos): one `EditorView` for the screen,
 * one `EditorState` per open tab (undo history, selection and scroll survive switching tabs).
 *
 * - The text comes from the controller (`tab.saved`); a new `version` (open, reload, change on disk
 *   without a local edit) puts it in, keeping the cursor where it was as far as the text allows.
 * - Dirty is "the text differs from what is on disk", reported to the controller on every change.
 * - `Ctrl+S` saves; `Ctrl+F` searches (with the phrases translated); the language loads on demand.
 * - `tab.target` (a `path:line` link, "Abrir no editor" of the diff) moves the cursor there once.
 * - Tab is not captured (keyboard users leave the editor with it); indent with the selection's
 *   `Ctrl+]` / `Ctrl+[`.
 */
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import type { JSX } from "@solidjs/web";
import { createEffect, onSettled } from "solid-js";

import type { FileEditorController } from "../lib/files/editor.ts";
import { languageFor } from "../lib/files/language.ts";
import { editorLook } from "./cmTheme.ts";

export interface CodeEditorProps {
  readonly controller: FileEditorController;
  /** The tab on screen. */
  readonly path: string;
  /** Accessible name of the text area, per file. */
  readonly labelFor: (path: string) => string;
  /** CodeMirror's phrases (search panel...) in the UI language. */
  readonly phrases: Readonly<Record<string, string>>;
  /** Saves the tab on screen (the screen shows the result). */
  readonly onSave: (path: string, text: string) => void;
  /** Hands over a way to read the text on screen (Salvar, Sobrescrever). */
  readonly controls?: (controls: CodeEditorControls) => void;
}

export interface CodeEditorControls {
  /** The text of the tab on screen, or `undefined` before the editor is up. */
  readonly text: () => string | undefined;
}

interface Cached {
  state: EditorState;
  /** `tab.version` this state was built from. */
  version: number;
}

/** Selection `head` moved to `line:column` (1-based), clamped to the document. */
export function positionOf(state: EditorState, line: number, column = 1): number {
  const number = Math.min(Math.max(1, Math.floor(line)), state.doc.lines);
  const info = state.doc.line(number);
  return info.from + Math.min(Math.max(0, Math.floor(column) - 1), info.length);
}

export function CodeEditor(props: CodeEditorProps): JSX.Element {
  let host: HTMLDivElement | undefined;
  let view: EditorView | undefined;
  const cache = new Map<string, Cached>();
  const language = new Compartment();
  const label = new Compartment();
  const phrases = new Compartment();
  /** The path whose state is in the view. */
  let shown: string | undefined;

  props.controls?.({ text: () => view?.state.doc.toString() });

  const save = () => {
    if (view === undefined || shown === undefined) return true;
    props.onSave(shown, view.state.doc.toString());
    return true;
  };

  const base = (): Extension => [
    lineNumbers(),
    highlightActiveLineGutter(),
    foldGutter(),
    history(),
    drawSelection(),
    indentOnInput(),
    bracketMatching(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    EditorState.tabSize.of(2),
    keymap.of([
      { key: "Mod-s", run: save, preventDefault: true },
      { key: "Mod-]", run: indentMore },
      { key: "Mod-[", run: indentLess },
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...defaultKeymap,
    ]),
    editorLook,
    EditorView.updateListener.of((update) => {
      if (!update.docChanged || shown === undefined) return;
      const tab = props.controller.tab(shown);
      if (tab === undefined) return;
      const text = update.state.doc;
      props.controller.setDirty(shown, text.length !== tab.saved.length || text.toString() !== tab.saved);
    }),
  ];

  const stateFor = (path: string, text: string, head: number | undefined): EditorState =>
    EditorState.create({
      doc: text,
      ...(head === undefined ? {} : { selection: EditorSelection.cursor(Math.min(head, text.length)) }),
      extensions: [
        base(),
        language.of([]),
        label.of(EditorView.contentAttributes.of({ "aria-label": props.labelFor(path) })),
        phrases.of(EditorState.phrases.of(props.phrases)),
      ],
    });

  /** Loads the language of `path` and plugs it into its state (in the view or in the cache). */
  const loadLanguage = (path: string) => {
    const load = languageFor(path).load;
    if (load === undefined) return;
    load().then(
      (extension) => {
        const effects = language.reconfigure(extension);
        if (view !== undefined && shown === path) {
          view.dispatch({ effects });
          return;
        }
        const cached = cache.get(path);
        if (cached !== undefined) cached.state = cached.state.update({ effects }).state;
      },
      () => {
        // Offline chunk or a failed import: the file stays without highlighting.
      },
    );
  };

  /** Puts `path` in the view, building or refreshing its state from the controller. */
  const show = (path: string) => {
    const tab = props.controller.tab(path);
    if (view === undefined || tab === undefined || tab.status !== "ready") return;
    if (shown !== undefined && shown !== path) {
      const previous = cache.get(shown);
      if (previous !== undefined) previous.state = view.state;
    }
    let cached = cache.get(path);
    if (cached === undefined || cached.version !== tab.version) {
      const head = cached?.state.selection.main.head;
      cached = { state: stateFor(path, tab.saved, head), version: tab.version };
      cache.set(path, cached);
      shown = path;
      view.setState(cached.state);
      loadLanguage(path);
    } else if (shown !== path) {
      shown = path;
      view.setState(cached.state);
    }
    const target = tab.target;
    if (target !== undefined) {
      const position = positionOf(view.state, target.line, target.column);
      view.dispatch({
        selection: EditorSelection.cursor(position),
        effects: EditorView.scrollIntoView(position, { y: "center" }),
      });
      props.controller.clearTarget(path);
      view.focus();
    }
  };

  onSettled(() => {
    if (host === undefined) return;
    view = new EditorView({ parent: host });
    show(props.path);
    return () => {
      view?.destroy();
      view = undefined;
      shown = undefined;
      cache.clear();
    };
  });

  // The tab on screen, its text version, its target and status.
  createEffect(
    () => {
      const tab = props.controller.tab(props.path);
      return { path: props.path, version: tab?.version, status: tab?.status, target: tab?.target };
    },
    (current) => {
      if (current.status === "ready") show(current.path);
    },
  );

  // Closed tabs drop their state.
  createEffect(
    () => props.controller.state.tabs.map((tab) => tab.path),
    (open) => {
      for (const path of [...cache.keys()]) if (!open.includes(path)) cache.delete(path);
    },
  );

  // The UI language changed: phrases and labels follow.
  createEffect(
    () => ({ phrases: props.phrases, label: props.labelFor(props.path) }),
    (current) => {
      if (view === undefined) return;
      view.dispatch({
        effects: [
          phrases.reconfigure(EditorState.phrases.of(current.phrases)),
          label.reconfigure(EditorView.contentAttributes.of({ "aria-label": current.label })),
        ],
      });
    },
  );

  return <div class="ed-code" ref={(element) => (host = element)} />;
}
