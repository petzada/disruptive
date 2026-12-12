/**
 * The language of a file for the editor: the name shown in the path bar and its CodeMirror support,
 * loaded on demand (each `@codemirror/lang-*` is its own chunk, fetched when a file of that kind
 * first opens).
 */
import type { Extension } from "@codemirror/state";

export interface FileLanguage {
  /** Shown in the path bar ("TypeScript"). Not translated: these are names. */
  readonly name: string;
  readonly load?: () => Promise<Extension>;
}

const javascript = (options: { typescript?: boolean; jsx?: boolean }) => () =>
  import("@codemirror/lang-javascript").then((module) => module.javascript(options));

const BY_EXTENSION: Readonly<Record<string, FileLanguage>> = {
  ts: { name: "TypeScript", load: javascript({ typescript: true }) },
  mts: { name: "TypeScript", load: javascript({ typescript: true }) },
  cts: { name: "TypeScript", load: javascript({ typescript: true }) },
  tsx: { name: "TypeScript JSX", load: javascript({ typescript: true, jsx: true }) },
  js: { name: "JavaScript", load: javascript({}) },
  mjs: { name: "JavaScript", load: javascript({}) },
  cjs: { name: "JavaScript", load: javascript({}) },
  jsx: { name: "JavaScript JSX", load: javascript({ jsx: true }) },
  json: { name: "JSON", load: () => import("@codemirror/lang-json").then((module) => module.json()) },
  jsonc: { name: "JSON", load: () => import("@codemirror/lang-json").then((module) => module.json()) },
  css: { name: "CSS", load: () => import("@codemirror/lang-css").then((module) => module.css()) },
  html: { name: "HTML", load: () => import("@codemirror/lang-html").then((module) => module.html()) },
  htm: { name: "HTML", load: () => import("@codemirror/lang-html").then((module) => module.html()) },
  md: { name: "Markdown", load: () => import("@codemirror/lang-markdown").then((module) => module.markdown()) },
  markdown: {
    name: "Markdown",
    load: () => import("@codemirror/lang-markdown").then((module) => module.markdown()),
  },
  py: { name: "Python", load: () => import("@codemirror/lang-python").then((module) => module.python()) },
  rs: { name: "Rust", load: () => import("@codemirror/lang-rust").then((module) => module.rust()) },
  yml: { name: "YAML", load: () => import("@codemirror/lang-yaml").then((module) => module.yaml()) },
  yaml: { name: "YAML", load: () => import("@codemirror/lang-yaml").then((module) => module.yaml()) },
  toml: { name: "TOML" },
  sh: { name: "Shell" },
  ps1: { name: "PowerShell" },
  sql: { name: "SQL" },
  go: { name: "Go" },
};

const PLAIN: FileLanguage = { name: "" };

/** The language of `path` by its extension (`""` as the name when unknown). */
export function languageFor(path: string): FileLanguage {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return PLAIN;
  return BY_EXTENSION[name.slice(dot + 1)] ?? PLAIN;
}

/** Whether `path` looks like code (the `file-code` icon) rather than a plain file. */
export function isCodeFile(path: string): boolean {
  return languageFor(path).load !== undefined;
}
