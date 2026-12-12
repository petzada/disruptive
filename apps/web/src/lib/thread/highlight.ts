/**
 * Light syntax highlighting for code blocks: comments, strings, numbers and keywords of the
 * languages the agent writes most (TS/JS, JSON, Python, Rust, Go, shell, CSS, SQL), and the
 * `+`/`-` lines of a diff. A single pass with regular expressions, no grammar: good enough to read,
 * cheap enough to run on every streamed chunk. The colors come from tokens (`thread.css`).
 */

export type TokenKind = "plain" | "comment" | "string" | "number" | "keyword" | "add" | "del" | "meta";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
}

interface Grammar {
  readonly keywords: ReadonlySet<string>;
  /** Line comment starters. */
  readonly line: ReadonlyArray<string>;
  /** Block comment, when the language has one. */
  readonly block?: readonly [open: string, close: string];
  /** String quotes. */
  readonly quotes: string;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/).filter((word) => word !== ""));

const JS_KEYWORDS = words(`
  abstract as async await break case catch class const continue debugger declare default delete do else
  enum export extends false finally for from function get if implements import in instanceof interface
  keyof let new null of private protected public readonly return satisfies set static super switch this
  throw true try type typeof undefined var void while with yield
`);
const PY_KEYWORDS = words(`
  and as assert async await break class continue def del elif else except False finally for from global
  if import in is lambda None nonlocal not or pass raise return self True try while with yield
`);
const RUST_KEYWORDS = words(`
  as async await break const continue crate dyn else enum extern false fn for if impl in let loop match
  mod move mut pub ref return self Self static struct super trait true type unsafe use where while
`);
const GO_KEYWORDS = words(`
  break case chan const continue default defer else fallthrough false for func go goto if import
  interface map nil package range return select struct switch true type var
`);
const SH_KEYWORDS = words(`
  case do done elif else esac export fi for function if in local return then until while
`);
const SQL_KEYWORDS = words(`
  select from where insert into values update set delete create table index view drop alter add
  primary key foreign references not null unique default and or join left right inner outer on as
  order by group having limit offset returning begin commit rollback transaction if exists
`);
const CSS_KEYWORDS = words(`important media supports keyframes from to var calc`);

const C_LIKE = { line: ["//"], block: ["/*", "*/"] as const };

const GRAMMARS: Readonly<Record<string, Grammar>> = {
  ts: { keywords: JS_KEYWORDS, ...C_LIKE, quotes: `"'\`` },
  json: { keywords: words("true false null"), line: [], quotes: `"` },
  py: { keywords: PY_KEYWORDS, line: ["#"], quotes: `"'` },
  rust: { keywords: RUST_KEYWORDS, ...C_LIKE, quotes: `"` },
  go: { keywords: GO_KEYWORDS, ...C_LIKE, quotes: `"'\`` },
  sh: { keywords: SH_KEYWORDS, line: ["#"], quotes: `"'` },
  sql: { keywords: SQL_KEYWORDS, line: ["--"], block: ["/*", "*/"], quotes: `'"` },
  css: { keywords: CSS_KEYWORDS, line: [], block: ["/*", "*/"], quotes: `"'` },
  toml: { keywords: words("true false"), line: ["#"], quotes: `"'` },
};

const ALIASES: Readonly<Record<string, string>> = {
  ts: "ts",
  tsx: "ts",
  typescript: "ts",
  js: "ts",
  jsx: "ts",
  javascript: "ts",
  mjs: "ts",
  cjs: "ts",
  json: "json",
  jsonc: "ts",
  py: "py",
  python: "py",
  rs: "rust",
  rust: "rust",
  go: "go",
  sh: "sh",
  bash: "sh",
  shell: "sh",
  zsh: "sh",
  console: "sh",
  ps1: "sh",
  powershell: "sh",
  sql: "sql",
  css: "css",
  scss: "css",
  toml: "toml",
  yaml: "toml",
  yml: "toml",
  java: "ts",
  c: "ts",
  cpp: "ts",
  cs: "ts",
  kotlin: "ts",
  swift: "ts",
};

/** Normalized language of a fence (`tsx` → `ts`), `diff`, or undefined when it is not known. */
export function languageOf(lang: string): string | undefined {
  const name = lang.toLowerCase();
  if (name === "diff" || name === "patch") return "diff";
  return ALIASES[name];
}

function pushToken(out: Token[], kind: TokenKind, text: string): void {
  if (text === "") return;
  const last = out[out.length - 1];
  if (last !== undefined && last.kind === kind) out[out.length - 1] = { kind, text: last.text + text };
  else out.push({ kind, text });
}

function highlightDiff(code: string): Token[] {
  const out: Token[] = [];
  const lines = code.split("\n");
  lines.forEach((line, index) => {
    const end = index < lines.length - 1 ? "\n" : "";
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) pushToken(out, "meta", line + end);
    else if (line.startsWith("+")) pushToken(out, "add", line + end);
    else if (line.startsWith("-")) pushToken(out, "del", line + end);
    else pushToken(out, "plain", line + end);
  });
  return out;
}

const NUMBER = /^(0x[\da-f_]+|\d[\d_]*(\.\d[\d_]*)?(e[+-]?\d+)?)\b/i;
const WORD = /^[A-Za-z_$][\w$]*/;

/** Tokens of `code` in `lang`. Unknown languages come back as one plain token. */
export function highlight(code: string, lang: string): Token[] {
  const name = languageOf(lang);
  if (name === "diff") return highlightDiff(code);
  const grammar = name === undefined ? undefined : GRAMMARS[name];
  if (grammar === undefined) return code === "" ? [] : [{ kind: "plain", text: code }];
  const out: Token[] = [];
  let index = 0;
  const caseInsensitive = name === "sql";
  while (index < code.length) {
    const rest = code.slice(index);
    const lineComment = grammar.line.find((start) => rest.startsWith(start));
    if (lineComment !== undefined) {
      const end = code.indexOf("\n", index);
      const stop = end === -1 ? code.length : end;
      pushToken(out, "comment", code.slice(index, stop));
      index = stop;
      continue;
    }
    if (grammar.block !== undefined && rest.startsWith(grammar.block[0])) {
      const end = code.indexOf(grammar.block[1], index + grammar.block[0].length);
      const stop = end === -1 ? code.length : end + grammar.block[1].length;
      pushToken(out, "comment", code.slice(index, stop));
      index = stop;
      continue;
    }
    const char = code[index] ?? "";
    if (grammar.quotes.includes(char)) {
      let stop = index + 1;
      while (stop < code.length && code[stop] !== char) {
        if (code[stop] === "\\") stop++;
        // A plain quote does not cross lines (a broken string must not paint the rest of the block).
        if (code[stop] === "\n" && char !== "`") break;
        stop++;
      }
      stop = Math.min(code.length, stop + 1);
      pushToken(out, "string", code.slice(index, stop));
      index = stop;
      continue;
    }
    const previous = code[index - 1] ?? "";
    if (/\d/.test(char) && !/[\w$]/.test(previous)) {
      const number = NUMBER.exec(rest)?.[0];
      if (number !== undefined) {
        pushToken(out, "number", number);
        index += number.length;
        continue;
      }
    }
    const word = WORD.exec(rest)?.[0];
    if (word !== undefined && !/[\w$]/.test(previous)) {
      const isKeyword = grammar.keywords.has(caseInsensitive ? word.toLowerCase() : word);
      pushToken(out, isKeyword ? "keyword" : "plain", word);
      index += word.length;
      continue;
    }
    pushToken(out, "plain", char);
    index++;
  }
  return out;
}
