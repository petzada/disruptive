/**
 * Comments to the agent (spec m1/05 §Comentários): lines selected in the diff plus a text. They pile
 * up in a local draft and "Enviar comentários ao agente" turns them into one message (`message.send`
 * with `delivery: "auto"`, so it goes to the thread queue while a turn runs): for each comment, the
 * file and lines, the excerpt as a `diff` block and the text.
 */
import type { I18n } from "@disruptive/i18n";

import { type DiffLine, linesBetween, type ParsedPatch } from "./patch.ts";

export interface DiffComment {
  readonly id: string;
  readonly path: string;
  /**
   * The lines in the file: the new file's numbers when the selection has any added or kept line,
   * else the old file's (only removed lines).
   */
  readonly side: "new" | "old";
  readonly start: number;
  readonly end: number;
  /** The selected lines as they were, with their `+`/`-`/` ` prefix. */
  readonly excerpt: string;
  readonly text: string;
  /** ISO 8601. */
  readonly createdAt: string;
}

/** Where a comment sits in the diff: after the line with this number on this side. */
export const anchorOf = (comment: Pick<DiffComment, "side" | "end">): string => `${comment.side}:${comment.end}`;

/** The anchor of a line, on the side its comments use (`new` for kept and added lines). */
export const lineAnchor = (line: DiffLine): string =>
  line.newNo !== undefined ? `new:${line.newNo}` : `old:${line.oldNo ?? 0}`;

const PREFIX: Readonly<Record<DiffLine["kind"], string>> = { context: " ", add: "+", del: "-" };

/** Lines and excerpt of the selection `[from, to]` (flat indices) of `parsed`. Undefined when empty. */
export function selectionOf(
  parsed: ParsedPatch,
  from: number,
  to: number,
): Pick<DiffComment, "side" | "start" | "end" | "excerpt"> | undefined {
  const lines = linesBetween(parsed, from, to);
  if (lines.length === 0) return undefined;
  const newNumbers = lines.flatMap((line) => (line.newNo === undefined ? [] : [line.newNo]));
  const oldNumbers = lines.flatMap((line) => (line.oldNo === undefined ? [] : [line.oldNo]));
  const side = newNumbers.length > 0 ? "new" : "old";
  const numbers = side === "new" ? newNumbers : oldNumbers;
  return {
    side,
    start: Math.min(...numbers),
    end: Math.max(...numbers),
    excerpt: lines.map((line) => `${PREFIX[line.kind]}${line.text}`).join("\n"),
  };
}

/** The texts of the message, from i18n (`diff.message.*`). */
export interface CommentMessageLabels {
  /** "Comentários da revisão do diff (2):" */
  readonly intro: (count: number) => string;
  /** "linha 13", "linhas 13–17" */
  readonly lines: (start: number, end: number) => string;
  /** "(versão anterior)": the numbers are of the old file. */
  readonly oldSide: string;
}

/** A fence longer than any run of backticks in `text`. */
function fenceFor(text: string): string {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

/** The message that "Enviar comentários ao agente" sends, in the order the comments were made. */
export function formatCommentsMessage(comments: ReadonlyArray<DiffComment>, labels: CommentMessageLabels): string {
  const blocks = comments.map((comment) => {
    const where = `\`${comment.path}\`, ${labels.lines(comment.start, comment.end)}`;
    const title = comment.side === "old" ? `${where} ${labels.oldSide}` : where;
    const fence = fenceFor(comment.excerpt);
    return [`**${title}**`, "", `${fence}diff`, comment.excerpt, fence, "", comment.text.trim()].join("\n");
  });
  return [labels.intro(comments.length), "", blocks.join("\n\n---\n\n")].join("\n");
}

/** The labels of the message in the current language (`diff.message.*`). */
export function commentLabels(i18n: Pick<I18n, "t">): CommentMessageLabels {
  return {
    intro: (count) => i18n.t("diff.message.intro", { count }),
    lines: (start, end) => i18n.t("diff.message.lines", { count: end - start + 1, start, end }),
    oldSide: i18n.t("diff.message.oldSide"),
  };
}
