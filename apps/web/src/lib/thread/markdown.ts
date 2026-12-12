/**
 * A small Markdown parser for the agent's answers: headings, paragraphs, lists (one level of
 * nesting is flattened), quotes, rules, tables (GFM), fenced code, and the inline marks (code,
 * bold, italic, strike, links). It returns a tree that `Markdown.tsx` renders with Solid, never
 * HTML: the agent's text is never parsed as markup, so it cannot inject anything.
 *
 * It is tolerant of text cut in the middle (streaming): an open code fence runs to the end and an
 * unclosed `**` stays as text.
 */

export type Inline =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "strong"; readonly children: Inline[] }
  | { readonly type: "em"; readonly children: Inline[] }
  | { readonly type: "del"; readonly children: Inline[] }
  | { readonly type: "link"; readonly href: string; readonly children: Inline[] }
  | { readonly type: "br" };

export type MdBlock =
  | { readonly type: "paragraph"; readonly children: Inline[] }
  | { readonly type: "heading"; readonly level: number; readonly children: Inline[] }
  | { readonly type: "code"; readonly lang: string; readonly text: string; readonly open: boolean }
  | { readonly type: "quote"; readonly children: MdBlock[] }
  | { readonly type: "list"; readonly ordered: boolean; readonly start: number; readonly items: Inline[][] }
  | { readonly type: "table"; readonly head: Inline[][]; readonly rows: Inline[][][] }
  | { readonly type: "rule" };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const BULLET = /^(\s*)([-*+])\s+(.*)$/;
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const isBlank = (line: string): boolean => line.trim() === "";

/** Cells of a table row: `| a | b |` → `["a", "b"]` (escaped pipes stay in the cell). */
function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < row.length; index++) {
    const char = row[index];
    if (char === "\\" && row[index + 1] === "|") {
      current += "|";
      index++;
    } else if (char === "|") {
      cells.push(current.trim());
      current = "";
    } else current += char;
  }
  cells.push(current.trim());
  return cells;
}

/** True when `line` starts a block other than a paragraph (so a paragraph ends before it). */
function startsBlock(line: string): boolean {
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    BULLET.test(line) ||
    ORDERED.test(line)
  );
}

export function parseMarkdown(source: string): MdBlock[] {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  const blocks: MdBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (isBlank(line)) {
      index++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? "```";
      const closing = new RegExp(`^ {0,3}${marker.startsWith("~") ? "~" : "`"}{${marker.length},}\\s*$`);
      const body: string[] = [];
      index++;
      let open = true;
      while (index < lines.length) {
        const next = lines[index] ?? "";
        if (closing.test(next)) {
          open = false;
          index++;
          break;
        }
        body.push(next);
        index++;
      }
      blocks.push({ type: "code", lang: (fence[2] ?? "").toLowerCase(), text: body.join("\n"), open });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push({ type: "heading", level: heading[1]?.length ?? 1, children: parseInline(heading[2] ?? "") });
      index++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      index++;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (index < lines.length) {
        const match = QUOTE.exec(lines[index] ?? "");
        if (match === null) break;
        body.push(match[1] ?? "");
        index++;
      }
      blocks.push({ type: "quote", children: parseMarkdown(body.join("\n")) });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = ORDERED.exec(line);
    if (bullet !== null || ordered !== null) {
      const isOrdered = bullet === null;
      const items: string[] = [];
      while (index < lines.length) {
        const current = lines[index] ?? "";
        const match = (isOrdered ? ORDERED : BULLET).exec(current) ?? (isOrdered ? BULLET : ORDERED).exec(current);
        if (match !== null) {
          items.push(match[3] ?? "");
          index++;
          continue;
        }
        // A continuation line (indented, not blank) joins the item above.
        if (!isBlank(current) && /^\s{2,}/.test(current) && items.length > 0) {
          items[items.length - 1] = `${items[items.length - 1]} ${current.trim()}`;
          index++;
          continue;
        }
        break;
      }
      blocks.push({
        type: "list",
        ordered: isOrdered,
        start: isOrdered ? Number(ordered?.[2] ?? 1) : 1,
        items: items.map((item) => parseInline(item)),
      });
      continue;
    }
    const nextLine = lines[index + 1];
    if (line.includes("|") && nextLine !== undefined && TABLE_SEPARATOR.test(nextLine) && nextLine.includes("-")) {
      const head = splitRow(line).map((cell) => parseInline(cell));
      const rows: Inline[][][] = [];
      index += 2;
      while (index < lines.length && !isBlank(lines[index] ?? "") && (lines[index] ?? "").includes("|")) {
        rows.push(splitRow(lines[index] ?? "").map((cell) => parseInline(cell)));
        index++;
      }
      blocks.push({ type: "table", head, rows });
      continue;
    }
    const body: string[] = [line];
    index++;
    while (index < lines.length) {
      const next = lines[index] ?? "";
      if (isBlank(next) || startsBlock(next)) break;
      body.push(next);
      index++;
    }
    blocks.push({ type: "paragraph", children: parseInline(body.join("\n")) });
  }
  return blocks;
}

const SAFE_URL = /^(https?:\/\/|mailto:)/i;

/** True for the links the timeline opens (http, https, mailto). Anything else renders as text. */
export function isSafeUrl(href: string): boolean {
  return SAFE_URL.test(href.trim());
}

/** Finds `closer` after `from`, not escaped, with something before it. */
function findCloser(text: string, closer: string, from: number): number {
  let at = text.indexOf(closer, from);
  while (at !== -1) {
    if (at > from && text[at - 1] !== "\\") return at;
    at = text.indexOf(closer, at + 1);
  }
  return -1;
}

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer !== "") out.push({ type: "text", text: buffer });
    buffer = "";
  };
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? "";
    const rest = text.slice(index);
    if (char === "\\" && index + 1 < text.length && /[\\`*_~[\]()#+\-.!|>]/.test(text[index + 1] ?? "")) {
      buffer += text[index + 1];
      index += 2;
      continue;
    }
    if (char === "\n") {
      // A line break inside a paragraph: kept (the agent's lists of lines read better that way).
      flush();
      out.push({ type: "br" });
      index++;
      continue;
    }
    if (char === "`") {
      const ticks = /^`+/.exec(rest)?.[0] ?? "`";
      const end = text.indexOf(ticks, index + ticks.length);
      if (end !== -1) {
        flush();
        const code = text.slice(index + ticks.length, end);
        out.push({
          type: "code",
          text: code.length > 2 && code.startsWith(" ") && code.endsWith(" ") ? code.slice(1, -1) : code,
        });
        index = end + ticks.length;
        continue;
      }
    }
    if (rest.startsWith("**") || rest.startsWith("__")) {
      const marker = rest.slice(0, 2);
      const end = findCloser(text, marker, index + 2);
      if (end !== -1) {
        flush();
        out.push({ type: "strong", children: parseInline(text.slice(index + 2, end)) });
        index = end + 2;
        continue;
      }
    }
    if (rest.startsWith("~~")) {
      const end = findCloser(text, "~~", index + 2);
      if (end !== -1) {
        flush();
        out.push({ type: "del", children: parseInline(text.slice(index + 2, end)) });
        index = end + 2;
        continue;
      }
    }
    if ((char === "*" || char === "_") && text[index + 1] !== " " && text[index + 1] !== char) {
      // `_` only opens at a word boundary: snake_case stays as is.
      const boundary = char === "*" || index === 0 || /[\s([{"']/.test(text[index - 1] ?? "");
      const end = boundary ? findCloser(text, char, index + 1) : -1;
      const closesWord =
        end !== -1 && (char === "*" || end + 1 >= text.length || /[\s.,;:!?)\]}"']/.test(text[end + 1] ?? ""));
      if (end !== -1 && closesWord && text[end - 1] !== " ") {
        flush();
        out.push({ type: "em", children: parseInline(text.slice(index + 1, end)) });
        index = end + 1;
        continue;
      }
    }
    if (char === "[") {
      const link = /^\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
      if (link !== null) {
        flush();
        const href = link[2] ?? "";
        const children = parseInline(link[1] ?? "");
        if (isSafeUrl(href)) out.push({ type: "link", href, children });
        else out.push(...children);
        index += link[0].length;
        continue;
      }
    }
    if ((char === "h" || char === "H") && /^https?:\/\//i.test(rest)) {
      const url = /^https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/i.exec(rest)?.[0];
      if (url !== undefined) {
        flush();
        out.push({ type: "link", href: url, children: [{ type: "text", text: url }] });
        index += url.length;
        continue;
      }
    }
    buffer += char;
    index++;
  }
  flush();
  return out;
}

/** Plain text of inline nodes (for accessible names and tests). */
export function inlineText(nodes: ReadonlyArray<Inline>): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "code":
          return node.text;
        case "br":
          return "\n";
        default:
          return inlineText(node.children);
      }
    })
    .join("");
}
