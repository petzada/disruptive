/**
 * Unified patch of one file (`diff.get`, docs/contracts/ade-rpc.md §Diff) parsed into hunks and
 * numbered lines, plus the rows of the two views of the "Revisar" screen (spec m1/05): unified (one
 * row per line) and side by side (old on the left, new on the right, removed and added lines paired
 * in order). No UI and no HTML: the patch is untrusted text and only ever becomes text nodes.
 */

export type LineKind = "context" | "add" | "del";

export interface DiffLine {
  readonly kind: LineKind;
  /** The line without its `+`/`-`/` ` prefix. */
  readonly text: string;
  /** Line number in the old file (context and removed lines). */
  readonly oldNo: number | undefined;
  /** Line number in the new file (context and added lines). */
  readonly newNo: number | undefined;
  /** Position in the file's flat list of lines (across hunks): what a selection points to. */
  readonly index: number;
  /** Followed by `\ No newline at end of file`. */
  readonly noNewline: boolean;
}

export interface Hunk {
  /** The whole `@@ -a,b +c,d @@ section` line. */
  readonly header: string;
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: ReadonlyArray<DiffLine>;
}

export interface ParsedPatch {
  readonly hunks: ReadonlyArray<Hunk>;
  /** Every line of every hunk, in order (`lines[i].index === i`). */
  readonly lines: ReadonlyArray<DiffLine>;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parses a unified patch (`diff --git` header included or not). Lines before the first hunk are skipped. */
export function parsePatch(patch: string): ParsedPatch {
  const hunks: Hunk[] = [];
  const all: DiffLine[] = [];
  let current: { header: string; oldStart: number; newStart: number; lines: DiffLine[] } | undefined;
  let oldNo = 0;
  let newNo = 0;

  const source = patch.endsWith("\n") ? patch.slice(0, -1) : patch;
  for (const raw of source.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const match = HUNK.exec(line);
    if (match !== null) {
      oldNo = Number(match[1]);
      newNo = Number(match[3]);
      current = { header: line, oldStart: oldNo, newStart: newNo, lines: [] };
      hunks.push(current);
      continue;
    }
    if (current === undefined) continue;
    const prefix = line.charAt(0);
    if (prefix === "\\") {
      const last = current.lines[current.lines.length - 1];
      if (last !== undefined) {
        const marked: DiffLine = { ...last, noNewline: true };
        current.lines[current.lines.length - 1] = marked;
        all[marked.index] = marked;
      }
      continue;
    }
    let next: DiffLine;
    const text = line.slice(1);
    if (prefix === "+") {
      next = { kind: "add", text, oldNo: undefined, newNo, index: all.length, noNewline: false };
      newNo++;
    } else if (prefix === "-") {
      next = { kind: "del", text, oldNo, newNo: undefined, index: all.length, noNewline: false };
      oldNo++;
    } else if (prefix === " " || line === "") {
      next = { kind: "context", text, oldNo, newNo, index: all.length, noNewline: false };
      oldNo++;
      newNo++;
    } else {
      // Another file's header (should not happen with one file per patch): stop this hunk.
      current = undefined;
      continue;
    }
    current.lines.push(next);
    all.push(next);
  }
  return { hunks, lines: all };
}

/** A row of the unified view: the hunk header, or one line. */
export type UnifiedRow =
  | { readonly kind: "hunk"; readonly header: string; readonly key: string }
  | { readonly kind: "line"; readonly line: DiffLine; readonly key: string };

export function unifiedRows(parsed: ParsedPatch): UnifiedRow[] {
  const rows: UnifiedRow[] = [];
  parsed.hunks.forEach((hunk, hunkIndex) => {
    rows.push({ kind: "hunk", header: hunk.header, key: `h${hunkIndex}` });
    for (const line of hunk.lines) rows.push({ kind: "line", line, key: `l${line.index}` });
  });
  return rows;
}

/** A row of the side-by-side view: the hunk header, or a pair (either side may be empty). */
export type SplitRow =
  | { readonly kind: "hunk"; readonly header: string; readonly key: string }
  | {
      readonly kind: "pair";
      readonly left: DiffLine | undefined;
      readonly right: DiffLine | undefined;
      readonly key: string;
    };

export function splitRows(parsed: ParsedPatch): SplitRow[] {
  const rows: SplitRow[] = [];
  parsed.hunks.forEach((hunk, hunkIndex) => {
    rows.push({ kind: "hunk", header: hunk.header, key: `h${hunkIndex}` });
    let dels: DiffLine[] = [];
    let adds: DiffLine[] = [];
    const flush = () => {
      const count = Math.max(dels.length, adds.length);
      for (let i = 0; i < count; i++) {
        const left = dels[i];
        const right = adds[i];
        rows.push({ kind: "pair", left, right, key: `p${left?.index ?? "x"}-${right?.index ?? "x"}` });
      }
      dels = [];
      adds = [];
    };
    for (const line of hunk.lines) {
      if (line.kind === "del") {
        // A removal after additions starts a new block.
        if (adds.length > 0) flush();
        dels.push(line);
      } else if (line.kind === "add") {
        adds.push(line);
      } else {
        flush();
        rows.push({ kind: "pair", left: line, right: line, key: `c${line.index}` });
      }
    }
    flush();
  });
  return rows;
}

/** The lines `[from, to]` (flat indices, in any order) of a parsed patch. */
export function linesBetween(parsed: ParsedPatch, from: number, to: number): DiffLine[] {
  const start = Math.max(0, Math.min(from, to));
  const end = Math.min(parsed.lines.length - 1, Math.max(from, to));
  return parsed.lines.slice(start, end + 1);
}

/** Cheap, stable hash of a patch (FNV-1a, 32 bits), to tell whether a file changed since "Visto". */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}
