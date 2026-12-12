/**
 * Links in terminal output (spec m1/06 §Terminal): URLs open in the system browser; `path:line`
 * opens in the Files tab. Pure logic, no DOM: the ghostty surface asks `extractTerminalLinks` for
 * the links of the (unwrapped) line under the pointer, and the panel reads the activated text with
 * `parseTerminalLink`.
 *
 * `collectWrappedTerminalLinkLine` comes from T3 Code v0.1.15 (`apps/web/src/terminal-links.ts`,
 * MIT); the detection itself is a smaller rewrite (URLs, absolute and relative paths, `:line:col`
 * and `(line,col)` positions).
 */

export type TerminalLinkKind = "url" | "path";

export interface TerminalLinkMatch {
  readonly kind: TerminalLinkKind;
  readonly text: string;
  /** Offset in the line, inclusive. */
  readonly start: number;
  /** Offset in the line, exclusive. */
  readonly end: number;
  /** A shorter reading of `text`, used when `text` as a whole is not a file. Unused for now. */
  readonly fallback?: { readonly text: string; readonly end: number };
}

export interface TerminalBufferLineLike {
  readonly isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface WrappedTerminalLinkLineSegment {
  readonly bufferLineNumber: number;
  readonly text: string;
  readonly startIndex: number;
  readonly endIndex: number;
}

export interface WrappedTerminalLinkLine {
  readonly text: string;
  readonly segments: ReadonlyArray<WrappedTerminalLinkLineSegment>;
}

const URL_PATTERN = /\bhttps?:\/\/[^\s"'`<>]+/giu;
// A root (drive, UNC, `~/`, `./`, `../`, `/`) or a bare first segment, then more segments, then an
// optional `:line[:col]` or `(line[,col])`. The lookbehind starts candidates only at a boundary.
const PATH_PATTERN =
  /(?<![\p{L}\p{N}._~/\\@+$-])(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\.{1,2}[\\/]|\/)?[\p{L}\p{N}._@+$-]+(?:[\\/][\p{L}\p{N}._@+$()[\]-]*)*(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\))?/gu;
const POSITION_PATTERN = /(?::(\d+)(?::(\d+))?|\((\d+)(?:,(\d+))?\))$/u;
const TRAILING_PUNCTUATION = /[.,;:!?'"]+$/u;
const ROOTED = /^(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\.{1,2}[\\/]|\/)/u;
const HAS_EXTENSION = /\.[\p{L}][\p{L}\p{N}_-]*$/u;

/** Drops closing brackets that have no opening one inside the link, like `(see https://a.b/c)`. */
function trimUnbalanced(text: string): string {
  let result = text;
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
  ];
  for (;;) {
    const last = result.at(-1);
    const pair = pairs.find(([, close]) => close === last);
    if (pair === undefined) return result;
    const opens = result.split(pair[0]).length - 1;
    const closes = result.split(pair[1]).length - 1;
    if (closes <= opens) return result;
    result = result.slice(0, -1);
  }
}

function trimLink(raw: string): string {
  let text = raw;
  for (;;) {
    const next = trimUnbalanced(text.replace(TRAILING_PUNCTUATION, ""));
    if (next === text) return text;
    text = next;
  }
}

function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

/** True when `text` reads as a file path rather than a plain word, a fraction or a version. */
function looksLikePath(text: string): boolean {
  const position = POSITION_PATTERN.exec(text);
  const path = position === null ? text : text.slice(0, position.index);
  if (!/\p{L}/u.test(path)) return false;
  if (ROOTED.test(path)) return path.length > 3 || /[\\/][\p{L}\p{N}]/u.test(path);
  if (/[\\/]/u.test(path)) {
    // `a/b` (two words) is too loose; ask for a file name with an extension or a position.
    return HAS_EXTENSION.test(path) || position !== null;
  }
  // A bare `name.ext` only counts with a position, as in `index.ts:12`.
  return position !== null && HAS_EXTENSION.test(path);
}

/** URLs and file paths in one (already unwrapped) line, in order. */
export function extractTerminalLinks(line: string): TerminalLinkMatch[] {
  const urls: TerminalLinkMatch[] = [];
  for (const match of line.matchAll(URL_PATTERN)) {
    const text = trimLink(match[0]);
    if (text.length <= "https://".length) continue;
    urls.push({ kind: "url", text, start: match.index, end: match.index + text.length });
  }
  const paths: TerminalLinkMatch[] = [];
  for (const match of line.matchAll(PATH_PATTERN)) {
    const text = trimLink(match[0]);
    const candidate = { start: match.index, end: match.index + text.length };
    if (text.length === 0 || urls.some((url) => overlaps(url, candidate))) continue;
    // `scheme://...` other than http(s) is not a path.
    if (line.slice(candidate.end, candidate.end + 3) === "://") continue;
    if (!looksLikePath(text)) continue;
    paths.push({ kind: "path", text, ...candidate });
  }
  return [...urls, ...paths].sort((a, b) => a.start - b.start);
}

/** What an activated link points to. */
export type TerminalLinkTarget =
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "file"; readonly path: string; readonly line?: number; readonly column?: number };

/** Reads the text of a link (`extractTerminalLinks().text`) as a URL or a file position. */
export function parseTerminalLink(text: string): TerminalLinkTarget {
  if (/^https?:\/\//iu.test(text)) return { kind: "url", url: text };
  const position = POSITION_PATTERN.exec(text);
  if (position === null) return { kind: "file", path: text };
  const line = Number(position[1] ?? position[3]);
  const columnText = position[2] ?? position[4];
  return {
    kind: "file",
    path: text.slice(0, position.index),
    line,
    ...(columnText === undefined ? {} : { column: Number(columnText) }),
  };
}

/** Joins the soft-wrapped rows around `bufferLineNumber` (1-based) into one logical line. */
export function collectWrappedTerminalLinkLine(
  bufferLineNumber: number,
  getLine: (bufferLineIndex: number) => TerminalBufferLineLike | null | undefined,
): WrappedTerminalLinkLine | null {
  const anchorLine = getLine(bufferLineNumber - 1);
  if (!anchorLine) return null;

  let startBufferLineNumber = bufferLineNumber;
  let startLine = anchorLine;

  while (startBufferLineNumber > 1 && startLine.isWrapped) {
    const previousLine = getLine(startBufferLineNumber - 2);
    if (!previousLine) return null;
    startBufferLineNumber -= 1;
    startLine = previousLine;
  }

  const segments: WrappedTerminalLinkLineSegment[] = [];
  let nextStartIndex = 0;
  let currentBufferLineNumber = startBufferLineNumber;

  for (;;) {
    const currentLine = getLine(currentBufferLineNumber - 1);
    if (!currentLine) break;

    const nextLine = getLine(currentBufferLineNumber);
    const hasWrappedContinuation = nextLine?.isWrapped === true;
    const text = currentLine.translateToString(!hasWrappedContinuation);

    segments.push({
      bufferLineNumber: currentBufferLineNumber,
      text,
      startIndex: nextStartIndex,
      endIndex: nextStartIndex + text.length,
    });
    nextStartIndex += text.length;

    if (!hasWrappedContinuation) break;
    currentBufferLineNumber += 1;
  }

  return {
    text: segments.map((segment) => segment.text).join(""),
    segments,
  };
}
