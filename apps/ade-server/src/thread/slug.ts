/**
 * Thread titles and slugs (spec m1/02 §Criação, items 2–3).
 *
 * The slug names the branch (`dsr/<slug>`) and the worktree folder (`<worktrees>/<repo>/<slug>`), so
 * it is ASCII kebab-case, at most 40 characters of `[a-z0-9-]`, and unique in the project.
 *
 * Diacritic folding and the Windows reserved names come from T3 Code (v0.1.15,
 * packages/shared/src/path.ts `foldLatinDiacritics`/`newProjectFolderName`, and
 * packages/shared/src/git.ts `sanitizeBranchFragment`/`resolveAutoFeatureBranchName`).
 */

export const SLUG_MAX_LENGTH = 40;
export const PROVISIONAL_TITLE_LENGTH = 40;
/** Used when nothing in the title survives the slugging (only emoji or punctuation, for example). */
export const FALLBACK_SLUG = "thread";

/** Latin letters NFKD does not decompose into a base letter plus marks. */
const LATIN_FOLDS: Readonly<Record<string, string>> = {
  ß: "ss",
  æ: "ae",
  Æ: "AE",
  œ: "oe",
  Œ: "OE",
  ø: "o",
  Ø: "O",
  đ: "d",
  Đ: "D",
  ð: "d",
  Ð: "D",
  ł: "l",
  Ł: "L",
  þ: "th",
  Þ: "TH",
  ı: "i",
};
const LATIN_FOLD_PATTERN = new RegExp(`[${Object.keys(LATIN_FOLDS).join("")}]`, "g");

/** Folder names Windows refuses, whatever the extension. */
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/** `ação` → `acao`, `Straße` → `Strasse`. */
export function foldLatinDiacritics(text: string): string {
  return text
    .replace(LATIN_FOLD_PATTERN, (letter) => LATIN_FOLDS[letter] ?? letter)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "");
}

/** Cuts `slug` to `max` characters without leaving a trailing `-`. */
function cut(slug: string, max: number): string {
  return slug.slice(0, max).replace(/-+$/, "");
}

/**
 * kebab-case of `text`: diacritics folded, lowercase, every run of other characters becomes `-`,
 * at most 40 characters, never a Windows reserved name. Empty when nothing survives.
 */
export function slugify(text: string, max: number = SLUG_MAX_LENGTH): string {
  const slug = cut(
    foldLatinDiacritics(text)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+/, ""),
    max,
  );
  return WINDOWS_RESERVED_NAME.test(slug) ? cut(`${slug}-${FALLBACK_SLUG}`, max) : slug;
}

/**
 * Base slug of a new thread: the title, or `<number>-<title>` for an issue. Never empty.
 */
export function threadSlugBase(title: string, issueNumber?: number): string {
  const text = issueNumber === undefined ? title : `${issueNumber} ${title}`;
  const slug = slugify(text);
  return slug === "" ? FALLBACK_SLUG : slug;
}

/**
 * `base`, or `base-2`, `base-3`... the first that `isTaken` refuses, still within 40 characters
 * (the base is cut to make room for the suffix). Deterministic: the same inputs give the same slug.
 */
export function uniqueSlug(base: string, isTaken: (candidate: string) => boolean): string {
  const root = cut(base, SLUG_MAX_LENGTH) || FALLBACK_SLUG;
  if (!isTaken(root)) return root;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${cut(root, SLUG_MAX_LENGTH - suffix.length) || FALLBACK_SLUG}${suffix}`;
    if (!isTaken(candidate)) return candidate;
  }
}

/** Whitespace collapsed to single spaces, trimmed. */
const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/** The first 40 characters of the message (whole code points), whitespace collapsed. */
export function provisionalTitle(text: string): string {
  return Array.from(squash(text)).slice(0, PROVISIONAL_TITLE_LENGTH).join("").trim();
}

export const MAX_TITLE_WORDS = 6;
const MAX_TITLE_LENGTH = 80;

/** Pairs that wrap a whole title. */
const QUOTE_PAIRS: Record<string, string> = { '"': '"', "'": "'", "“": "”", "”": "”", "‘": "’", "«": "»", "`": "`" };
/**
 * A label the model may put before the title (issue #145): `Título:`, `Título em pt-BR:`, `Title:`,
 * `Suggested title:`, `Título sugerido:`, with Markdown marks around. Up to 3 words before and 4 after.
 */
const TITLE_LABEL =
  /^[*_]*(?:[\p{L}-]+\s+){0,3}?(?:t[íi]tulo|title)(?:\s+[\p{L}\p{N}-]+){0,4}?\s*[*_]*\s*:\s*[*_]*\s*/iu;

/** Takes off quotes around the whole title (never the ones inside: `Corrigir "Revisar"` stays). */
function unwrap(text: string): string {
  let current = text.trim();
  for (;;) {
    const before = current;
    current = current.replace(/^[*_]+|[*_]+$/g, "").trim();
    const first = current.charAt(0);
    const close = QUOTE_PAIRS[first];
    const inner = current.slice(1, -1);
    // Only a pair around everything: in `"Corrigir" o "Revisar"` the quotes belong to the words.
    if (
      close !== undefined &&
      current.length >= 2 &&
      current.endsWith(close) &&
      !inner.includes(first) &&
      !inner.includes(close)
    ) {
      current = inner.trim();
    }
    if (current === before) return current;
  }
}

/**
 * Cleans what the model returned: first non-empty line, without a label (`Título em pt-BR:`), quotes
 * around it, Markdown marks or trailing punctuation, at most 6 words. `null` when nothing is left.
 */
export function sanitizeGeneratedTitle(raw: string): string | null {
  const line = raw
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (line === undefined) return null;
  let text = unwrap(line.replace(/^#+\s*/, ""));
  for (;;) {
    const next = unwrap(text.replace(TITLE_LABEL, ""));
    if (next === text) break;
    text = next;
  }
  const cleaned = squash(unwrap(text.replace(/[.!?:;,…]+$/u, "")).replace(/[.!?:;,…]+$/u, ""));
  if (cleaned === "") return null;
  const words = cleaned.split(" ").slice(0, MAX_TITLE_WORDS).join(" ");
  const short = Array.from(words).slice(0, MAX_TITLE_LENGTH).join("").trim();
  return short === "" ? null : short;
}
