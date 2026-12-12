/**
 * CodeMirror theme from the design tokens (screen 15, `.ed-body`): every color is a CSS variable, so
 * the editor follows the light and dark themes without being rebuilt. The syntax colors are the ones
 * of the code blocks of the conversation (`.tok-*` in `thread.css`).
 */
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

const theme = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--color-text)",
    backgroundColor: "var(--color-surface-raised)",
    fontSize: "var(--text-code)",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "22px" },
  ".cm-content": { caretColor: "var(--color-primary)", padding: "var(--space-2) 0 var(--space-12)" },
  ".cm-line": { paddingLeft: "var(--space-2)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--color-primary)", borderLeftWidth: "2px" },
  ".cm-gutters": {
    backgroundColor: "var(--color-surface-raised)",
    color: "var(--color-text-placeholder)",
    border: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "40px", paddingRight: "var(--space-3)" },
  ".cm-activeLine": { backgroundColor: "var(--color-tint-hover-soft)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--color-tint-hover-soft)", color: "var(--color-text)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: "var(--color-tint-selected)" },
  ".cm-selectionMatch": { backgroundColor: "var(--color-tint-hover)" },
  ".cm-searchMatch": { backgroundColor: "var(--color-warn-bg)", outline: "1px solid var(--color-warn)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--color-tint-selected)" },
  "&.cm-focused .cm-matchingBracket": {
    backgroundColor: "var(--color-tint-hover)",
    outline: "1px solid var(--color-border-hover)",
  },
  "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: "var(--color-danger-bg)" },
  ".cm-panels": {
    backgroundColor: "var(--color-surface)",
    color: "var(--color-text)",
    fontFamily: "var(--font-sans)",
    fontSize: "var(--text-small)",
  },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--color-divider)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--color-divider)" },
  ".cm-panel input[type=text], .cm-textfield": {
    backgroundColor: "var(--color-surface-raised)",
    color: "var(--color-text)",
    border: "1px solid var(--color-border)",
    borderRadius: "var(--radius-sm)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-small)",
  },
  ".cm-panel button, .cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--color-surface)",
    color: "var(--color-text)",
    border: "1px solid var(--color-border)",
    borderRadius: "var(--radius-sm)",
    fontFamily: "var(--font-sans)",
    fontSize: "var(--text-small)",
  },
  ".cm-panel button:hover, .cm-button:hover": { backgroundColor: "var(--color-tint-hover)" },
  ".cm-panel input:focus-visible, .cm-panel button:focus-visible, .cm-textfield:focus-visible, .cm-button:focus-visible":
    { outline: "2px solid var(--color-focus)", outlineOffset: "1px" },
  ".cm-panel label": { color: "var(--color-text-muted)" },
  ".cm-tooltip": {
    backgroundColor: "var(--color-surface-raised)",
    color: "var(--color-text)",
    border: "1px solid var(--color-border)",
    borderRadius: "var(--radius-md)",
  },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--color-tint-hover)",
    color: "var(--color-text-muted)",
    border: "none",
  },
});

const highlight = HighlightStyle.define([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.moduleKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.modifier,
      tags.bool,
      tags.null,
      tags.self,
      tags.atom,
    ],
    color: "var(--color-accent-text)",
  },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character], color: "var(--color-success-text)" },
  { tag: [tags.number, tags.integer, tags.float, tags.unit], color: "var(--color-warn-text)" },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: "var(--color-text-muted)",
    fontStyle: "italic",
  },
  {
    tag: [tags.meta, tags.processingInstruction, tags.tagName, tags.typeName, tags.className],
    color: "var(--color-accent-text)",
  },
  { tag: [tags.attributeName, tags.propertyName], color: "var(--color-text)" },
  { tag: tags.heading, fontWeight: "var(--weight-strong)" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strong, fontWeight: "var(--weight-strong)" },
  { tag: tags.link, color: "var(--color-accent-text)", textDecoration: "underline" },
  { tag: tags.invalid, color: "var(--color-danger-text)" },
  { tag: tags.inserted, color: "var(--color-success-text)" },
  { tag: tags.deleted, color: "var(--color-danger-text)" },
]);

/** The editor's look: theme and syntax colors. */
export const editorLook: Extension = [theme, syntaxHighlighting(highlight)];
