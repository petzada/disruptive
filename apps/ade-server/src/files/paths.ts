/**
 * Confines a path of `files.*` to the thread's worktree (docs/contracts/ade-rpc.md §Arquivos).
 *
 * Refused, before touching the disk: empty (unless the root is allowed), NUL, absolute paths and
 * drive letters, `..`, any `.git` segment, and `:` in a segment (NTFS alternate streams). Then on the
 * disk: the real path of the target (or, for a new file, of its closest existing ancestor) must be the
 * worktree's real path or inside it, so a symbolic link or junction cannot lead out of it.
 */
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { InvalidPath } from "@disruptive/contracts";

/** `path` with `/`, without `./` segments nor a trailing `/` (`""` is the root). */
export function normalizeRelative(path: string): string {
  return path
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
}

/** Lexical checks only (no disk). Throws `InvalidPath`. */
export function checkRelative(path: string, options: { readonly allowRoot?: boolean } = {}): string {
  const refuse = () => new InvalidPath({ path });
  if (path.includes("\0")) throw refuse();
  const slashed = path.replaceAll("\\", "/");
  if (isAbsolute(path) || slashed.startsWith("/") || /^[a-zA-Z]:/.test(slashed)) throw refuse();
  const normalized = normalizeRelative(path);
  if (normalized === "") {
    if (options.allowRoot === true) return "";
    throw refuse();
  }
  for (const segment of normalized.split("/")) {
    if (segment === ".." || segment.toLowerCase() === ".git" || segment.includes(":")) throw refuse();
  }
  return normalized;
}

const within = (root: string, candidate: string) => candidate === root || candidate.startsWith(root + sep);

/** The real path of `absolute`, or of its closest existing ancestor (and whether it was the path itself). */
async function closestReal(absolute: string): Promise<{ readonly real: string; readonly exact: boolean }> {
  let current = absolute;
  let exact = true;
  for (;;) {
    try {
      return { real: await realpath(current), exact };
    } catch {
      const parent = dirname(current);
      if (parent === current) return { real: current, exact: false };
      current = parent;
      exact = false;
    }
  }
}

export interface ResolvedPath {
  /** Relative, with `/` (`""` for the root). */
  readonly relative: string;
  /** `root` joined with `relative`, as asked (not following links). */
  readonly absolute: string;
  /** Where the bytes really are: the real path when the target exists, else `absolute`. */
  readonly target: string;
}

/**
 * Resolves `path` inside `root`, or throws `InvalidPath`. With `allowRoot`, `""` is the root itself
 * (for `files.tree`).
 */
export async function resolveInside(
  root: string,
  path: string,
  options: { readonly allowRoot?: boolean } = {},
): Promise<ResolvedPath> {
  const normalized = checkRelative(path, options);
  const base = resolve(root);
  const absolute = resolve(base, normalized);
  const rel = relative(base, absolute);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new InvalidPath({ path });
  const realRoot = await realpath(base).catch(() => base);
  const found = await closestReal(absolute);
  if (!within(realRoot, found.real)) throw new InvalidPath({ path });
  return { relative: normalized, absolute, target: found.exact ? found.real : absolute };
}
