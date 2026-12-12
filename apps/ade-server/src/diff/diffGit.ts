/**
 * The git side of the diff screen (spec m1/05), over the system `git`: the changed files of a
 * worktree against a base, their patches, and throwing away the changes of a file.
 *
 * The worktree is compared with `git diff <base>` on a temporary index (`GIT_INDEX_FILE`, a copy of
 * the real one, so the stat cache is reused) where `git add -A -N` marked the untracked files as
 * "intent to add": they show up as new files, `.gitignore` is respected, no blob is written and the
 * real index is never touched. Renames are detected (`-M`).
 */
import { randomUUID } from "node:crypto";
import { copyFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { type DiffFile, type DiffFileStatus, GitError } from "@disruptive/contracts";

import { DEFAULT_GIT_TIMEOUT_MS, type Env, type GitRunResult, runGit } from "../git/runGit.ts";

export interface DiffGitContext {
  readonly env: Env;
  /** Limit of each git command. Default 60 s. */
  readonly timeoutMs?: number;
}

/** Tree of an empty repository (`git hash-object -t tree /dev/null`), the base before the first commit. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Options common to every diff: no external diff, no textconv, no color, renames, plain paths. */
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "-M"] as const;

const firstLine = (text: string) => text.split(/\r?\n/, 1)[0]?.trim() ?? "";

const git = (ctx: DiffGitContext, cwd: string, args: ReadonlyArray<string>, extraEnv?: Env): Promise<GitRunResult> =>
  runGit(["-c", "core.quotePath=false", ...args], {
    cwd,
    env: ctx.env,
    ...(extraEnv === undefined ? {} : { extraEnv }),
    timeoutMs: ctx.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
  });

const gitError = (result: GitRunResult, what: string) =>
  new GitError({ stderr: result.stderr.trim() || `${what} (exit ${result.code})` });

async function output(ctx: DiffGitContext, cwd: string, args: ReadonlyArray<string>, extraEnv?: Env) {
  const result = await git(ctx, cwd, args, extraEnv);
  if (result.code !== 0) throw gitError(result, `git ${args[0] ?? ""}`);
  return result.stdout;
}

/** A pathspec that matches `path` literally (no glob, no magic). */
export const literal = (path: string) => `:(literal)${path}`;

/** `HEAD`'s commit, or `null` in a repository without commits. */
export async function headCommit(ctx: DiffGitContext, cwd: string): Promise<string | null> {
  const result = await git(ctx, cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const sha = result.code === 0 ? firstLine(result.stdout) : "";
  return sha === "" ? null : sha;
}

/** Absolute git dir of the worktree (`<repo>/.git/worktrees/<name>` for a linked worktree). */
export async function gitDir(ctx: DiffGitContext, cwd: string): Promise<string> {
  return firstLine(await output(ctx, cwd, ["rev-parse", "--absolute-git-dir"]));
}

/**
 * Runs `use` with the environment of a temporary index that mirrors the worktree: a copy of the real
 * index plus `git add -A -N` (untracked files as intent-to-add). Removed afterwards.
 */
export async function withWorktreeIndex<A>(
  ctx: DiffGitContext,
  cwd: string,
  use: (extraEnv: Env) => Promise<A>,
): Promise<A> {
  const indexFile = join(tmpdir(), `disruptive-diff-${randomUUID()}.index`);
  const extraEnv: Env = { GIT_INDEX_FILE: indexFile };
  try {
    const real = firstLine(await output(ctx, cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]));
    // No index yet (fresh repository): git starts from an empty one.
    await copyFile(real, indexFile).catch(() => undefined);
    await output(ctx, cwd, ["add", "-A", "-N"], extraEnv);
    return await use(extraEnv);
  } finally {
    await rm(indexFile, { force: true }).catch(() => undefined);
  }
}

const statusOf = (letter: string): DiffFileStatus => {
  if (letter === "A") return "A";
  if (letter === "D") return "D";
  if (letter === "R" || letter === "C") return "R";
  return "M";
};

interface RawEntry {
  readonly path: string;
  readonly status: DiffFileStatus;
  readonly from?: string;
}

/**
 * Parser of `git diff -z --raw --numstat`: first the raw records (`:<modes> <shas> <status>\0<path>\0`,
 * or `\0<old>\0<new>\0` for a rename), then the numstat ones (`<add>\t<del>\t<path>\0`, or
 * `<add>\t<del>\t\0<old>\0<new>\0`; `-\t-` for a binary file), in the same order.
 */
export function parseRawNumstat(stdout: string): ReadonlyArray<Omit<DiffFile, "patch" | "truncated">> {
  const tokens = stdout.split("\0");
  const raw: Array<RawEntry> = [];
  const stats: Array<{ additions: number; deletions: number; binary: boolean }> = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i] ?? "";
    if (token === "") {
      i++;
      continue;
    }
    if (token.startsWith(":")) {
      const letter = (token.split(" ").at(-1) ?? "M").charAt(0);
      if (letter === "R" || letter === "C") {
        const from = tokens[i + 1] ?? "";
        const path = tokens[i + 2] ?? "";
        raw.push({ path, status: statusOf(letter), from });
        i += 3;
      } else {
        raw.push({ path: tokens[i + 1] ?? "", status: statusOf(letter) });
        i += 2;
      }
      continue;
    }
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(token);
    if (match === null) {
      i++;
      continue;
    }
    const binary = match[1] === "-";
    stats.push({
      additions: binary ? 0 : Number(match[1]),
      deletions: binary ? 0 : Number(match[2]),
      binary,
    });
    // A rename leaves the path empty and puts the old and new paths in the next two tokens.
    i += match[3] === "" ? 3 : 1;
  }
  return raw.map((entry, index) => {
    const stat = stats[index] ?? { additions: 0, deletions: 0, binary: false };
    return {
      path: entry.path,
      status: entry.status,
      ...(entry.from === undefined || entry.from === "" ? {} : { from: entry.from }),
      ...stat,
    };
  });
}

/** Splits a multi-file patch at each `diff --git ` line (content lines always start with ` `, `+` or `-`). */
export function splitPatch(patch: string): ReadonlyArray<string> {
  if (patch === "") return [];
  const sections: Array<string> = [];
  let start = 0;
  let index = patch.startsWith("diff --git ") ? 0 : patch.indexOf("\ndiff --git ");
  if (index < 0) return [patch];
  if (index > 0) index += 1;
  start = index;
  while (true) {
    const next = patch.indexOf("\ndiff --git ", start + 1);
    if (next < 0) {
      sections.push(patch.slice(start));
      break;
    }
    sections.push(patch.slice(start, next + 1));
    start = next + 1;
  }
  return sections;
}

/** `text` cut to `limit` characters at a line boundary, and whether it was cut. */
export function truncatePatch(text: string, limit: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const cut = text.lastIndexOf("\n", limit);
  return { text: text.slice(0, cut > 0 ? cut + 1 : limit), truncated: true };
}

export interface ChangedFilesOptions {
  /** Only this file (its new path), with its patch. */
  readonly path?: string;
  /** The unified patch of every file. */
  readonly patches?: boolean;
  /** Limit of one file's patch, in characters. */
  readonly maxPatchChars: number;
  /** Limit of all the patches together; a patch that does not fit is left out (`truncated`). */
  readonly maxTotalPatchChars: number;
}

/**
 * The files the worktree changed against `base` (a commit), with their patches when asked for. With
 * `path`, only that file: the list is still computed whole, so a rename is seen as one (old + new).
 */
export async function changedFiles(
  ctx: DiffGitContext,
  cwd: string,
  base: string,
  options: ChangedFilesOptions,
): Promise<ReadonlyArray<DiffFile>> {
  return withWorktreeIndex(ctx, cwd, async (extraEnv) => {
    const all = parseRawNumstat(
      await output(ctx, cwd, ["diff", ...DIFF_FLAGS, "-z", "--raw", "--numstat", base], extraEnv),
    );
    const wanted = options.path?.replaceAll("\\", "/");
    const listed = wanted === undefined ? all : all.filter((file) => file.path === wanted);
    if ((wanted === undefined && !options.patches) || listed.length === 0) return listed;
    const pathspec =
      wanted === undefined
        ? []
        : ["--", ...listed.flatMap((file) => [file.path, ...(file.from ? [file.from] : [])]).map(literal)];
    const sections = splitPatch(await output(ctx, cwd, ["diff", ...DIFF_FLAGS, base, ...pathspec], extraEnv));
    let budget = options.maxTotalPatchChars;
    return listed.map((file, index): DiffFile => {
      const section = sections[index];
      if (section === undefined || file.binary) return file;
      const cut = truncatePatch(section, options.maxPatchChars);
      // A patch that does not fit in what is left of the budget is left out whole (never half a hunk).
      if (cut.text.length > budget) return { ...file, truncated: true };
      budget -= cut.text.length;
      return { ...file, patch: cut.text, ...(cut.truncated ? { truncated: true } : {}) };
    });
  });
}

/**
 * `path` (from the UI) as a path inside the worktree, or a `GitError`: no absolute path, no `..`,
 * nothing in `.git`, no NUL, and (when its folder exists) no symlink leading out of the worktree.
 */
export async function insideWorktree(cwd: string, path: string): Promise<string> {
  const refuse = () => new GitError({ stderr: `invalid path: ${path}` });
  const normalized = path.replaceAll("\\", "/");
  if (normalized === "" || normalized.includes("\0") || isAbsolute(path) || /^[a-zA-Z]:/.test(normalized)) {
    throw refuse();
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "..") || segments[0]?.toLowerCase() === ".git") throw refuse();
  const root = resolve(cwd);
  const absolute = resolve(root, normalized);
  const rel = relative(root, absolute);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw refuse();
  const realRoot = await realpath(root).catch(() => root);
  const realParent = await realpath(dirname(absolute)).catch(() => null);
  if (realParent !== null && realParent !== realRoot && !realParent.startsWith(realRoot + sep)) throw refuse();
  return absolute;
}

/** Whether `HEAD` has `path`. */
async function inHead(ctx: DiffGitContext, cwd: string, path: string): Promise<boolean> {
  return (await git(ctx, cwd, ["cat-file", "-e", `HEAD:${path}`])).code === 0;
}

/**
 * Throws away the uncommitted changes of `paths` (each already checked with `insideWorktree`): a file
 * in `HEAD` is restored (index and worktree); a new one leaves the index and is deleted.
 */
export async function discardPaths(
  ctx: DiffGitContext,
  cwd: string,
  paths: ReadonlyArray<{ readonly path: string; readonly absolute: string }>,
): Promise<void> {
  const hasHead = (await headCommit(ctx, cwd)) !== null;
  for (const { path, absolute } of paths) {
    const normalized = path.replaceAll("\\", "/");
    if (hasHead && (await inHead(ctx, cwd, normalized))) {
      await output(ctx, cwd, ["restore", "--source=HEAD", "--staged", "--worktree", "--", literal(normalized)]);
    } else {
      await output(ctx, cwd, ["rm", "--cached", "-q", "--ignore-unmatch", "--", literal(normalized)]);
      await rm(absolute, { force: true });
    }
  }
}

/**
 * The paths among `paths` that `.gitignore` (and `info/exclude`) ignores. On a git failure, none
 * (so the caller treats the change as relevant).
 */
export async function ignoredPaths(
  ctx: DiffGitContext,
  cwd: string,
  paths: ReadonlyArray<string>,
): Promise<ReadonlySet<string>> {
  if (paths.length === 0) return new Set();
  // `-z` only works with `--stdin`, which `runGit` does not feed: one path per line (a path with a
  // line break or quotes comes back quoted and is simply not matched, so it counts as a change).
  const result = await git(ctx, cwd, ["check-ignore", "--", ...paths]);
  // 0: some ignored; 1: none; anything else: an error.
  if (result.code !== 0) return new Set();
  return new Set(result.stdout.split(/\r?\n/).filter((path) => path !== ""));
}
