/**
 * Tool calls written as text never reach the owner's DM (issue #347). A model without the tools it expected sometimes
 * writes the call itself in its answer (`<function_calls>`, `<invoke name="Write">`, `<tool_use>`…); the CLI does not
 * run it, so it is only noise, and it reads as if something happened.
 *
 * Conservative on purpose:
 * - only these tag names (with or without a namespace prefix such as `antml:`), as an opening or closing tag: an
 *   opening tag drops everything up to its own closing tag (or the end of the answer, when it never closes); a stray
 *   closing tag is dropped alone. Any other `<…>` passes as it is;
 * - nothing inside a fenced code block (```), where a model shows markup on purpose;
 * - it works on the stream: text that may be the start of such a tag (or of a fence) is held until it is clear, and
 *   given back at `end()` when it was not one.
 */

const TAG_NAMES = ["function_calls", "invoke", "tool_use", "tool_call", "tool_calls", "function_call", "parameter"];
const PREFIX = /^(?:[a-z][a-z0-9_-]{0,15}:)?/;
/** Longest tag text held while waiting for its `>` (attributes included). Past it, it is not a tag of ours. */
const MAX_TAG_CHARS = 512;
const FENCE = "```";

type TagMatch =
  | { readonly kind: "open"; readonly length: number; readonly close: string; readonly selfClosing: boolean }
  | { readonly kind: "close"; readonly length: number }
  | { readonly kind: "maybe" }
  | { readonly kind: "no" };

/** What `text` (starting at `<`) is: one of our tags, possibly one (needs more text), or not one. */
export function matchTag(text: string): TagMatch {
  const head = /^<(\/?)([A-Za-z0-9:_-]*)/.exec(text);
  if (!head) return { kind: "no" };
  const slash = head[1] ?? "";
  const qualified = (head[2] ?? "").toLowerCase();
  const rest = text.slice(head[0].length);
  const prefix = PREFIX.exec(qualified)?.[0] ?? "";
  const name = qualified.slice(prefix.length);
  // Still typing the name: the next piece tells (and `end` gives it back when nothing comes).
  if (rest === "") return text.length > 64 ? { kind: "no" } : { kind: "maybe" };
  if (!TAG_NAMES.includes(name)) return { kind: "no" };
  const first = rest[0] ?? "";
  if (first !== ">" && first !== "/" && !/\s/.test(first)) return { kind: "no" };
  const end = rest.indexOf(">");
  if (end === -1) return text.length > MAX_TAG_CHARS ? { kind: "no" } : { kind: "maybe" };
  const length = head[0].length + end + 1;
  if (slash) return { kind: "close", length };
  return { kind: "open", length, close: `</${qualified}>`, selfClosing: rest[end - 1] === "/" };
}

/** One per answer: `push` each streamed piece, `end` once. `removed` counts the blocks taken out. */
export class ToolMarkupFilter {
  removed = 0;
  private pending = "";
  private inFence = false;
  /** The closing tag that ends the block being dropped. */
  private dropping: string | undefined;

  push(text: string): string {
    let buf = this.pending + text;
    this.pending = "";
    let out = "";
    while (buf.length > 0) {
      if (this.dropping) {
        const at = indexOfIgnoreCase(buf, this.dropping);
        if (at === -1) {
          // Keep what may be the start of the closing tag; the rest is dropped.
          const keep = Math.min(buf.length, this.dropping.length - 1);
          this.pending = buf.slice(buf.length - keep);
          return out;
        }
        buf = buf.slice(at + this.dropping.length);
        this.dropping = undefined;
        continue;
      }
      if (this.inFence) {
        const at = buf.indexOf(FENCE);
        if (at === -1) {
          const hold = trailingBackticks(buf);
          out += buf.slice(0, buf.length - hold);
          this.pending = buf.slice(buf.length - hold);
          return out;
        }
        out += buf.slice(0, at + FENCE.length);
        buf = buf.slice(at + FENCE.length);
        this.inFence = false;
        continue;
      }
      const lt = buf.indexOf("<");
      const fence = buf.indexOf(FENCE);
      if (fence !== -1 && (lt === -1 || fence < lt)) {
        out += buf.slice(0, fence + FENCE.length);
        buf = buf.slice(fence + FENCE.length);
        this.inFence = true;
        continue;
      }
      if (lt === -1) {
        const hold = trailingBackticks(buf);
        out += buf.slice(0, buf.length - hold);
        this.pending = buf.slice(buf.length - hold);
        return out;
      }
      out += buf.slice(0, lt);
      buf = buf.slice(lt);
      const match = matchTag(buf);
      switch (match.kind) {
        case "maybe":
          this.pending = buf;
          return out;
        case "no":
          out += "<";
          buf = buf.slice(1);
          break;
        case "close":
          this.removed++;
          buf = buf.slice(match.length);
          break;
        case "open":
          this.removed++;
          buf = buf.slice(match.length);
          if (!match.selfClosing) this.dropping = match.close;
          break;
      }
    }
    return out;
  }

  /** The answer is over: what was held and turned out not to be a tag of ours. A block never closed stays out. */
  end(): string {
    const rest = this.pending;
    this.pending = "";
    if (this.dropping) {
      this.dropping = undefined;
      return "";
    }
    if (rest.startsWith("<") && !this.inFence) {
      // An unfinished tag of ours at the very end is dropped; anything else is given back.
      const match = matchTag(rest);
      if (match.kind === "maybe" && looksLikeOurs(rest)) {
        this.removed++;
        return "";
      }
    }
    return rest;
  }
}

/** A held `<…` whose name is already one of ours (not just a prefix of one, like `<p`). */
function looksLikeOurs(text: string): boolean {
  const head = /^<\/?([A-Za-z0-9:_-]*)/.exec(text);
  const qualified = (head?.[1] ?? "").toLowerCase();
  const name = qualified.slice((PREFIX.exec(qualified)?.[0] ?? "").length);
  return TAG_NAMES.includes(name) && text.length > (head?.[0].length ?? 0);
}

/** Where `needle` (ASCII) is in `text`, ignoring case, without changing `text`'s indexes. */
function indexOfIgnoreCase(text: string, needle: string): number {
  const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  return text.search(re);
}

function trailingBackticks(text: string): number {
  let n = 0;
  while (n < 2 && text.endsWith("`".repeat(n + 1))) n++;
  return n;
}

/** The whole text at once (tests, a brain that answers in one piece). */
export function stripToolMarkup(text: string): { readonly text: string; readonly removed: number } {
  const filter = new ToolMarkupFilter();
  const out = filter.push(text) + filter.end();
  return { text: out, removed: filter.removed };
}
