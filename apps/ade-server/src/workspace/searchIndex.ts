/**
 * What `workspace.searchFiles` asks of an engine, and the fallback engine used when fff does not load
 * (no native library for the platform, a broken install, a sidecar shipped without its
 * `node_modules`): the file list of `git ls-files` (tracked plus untracked, without what `.gitignore`
 * ignores), or a walk of the folder when it is not a repository, ranked in TypeScript.
 */
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import type { WorkspaceEntry } from "@disruptive/contracts";

import { type Env, runGit } from "../git/runGit.ts";

export interface SearchIndex {
  readonly engine: "fff" | "git";
  /** Resolves when the first scan ends. Searches before that see what is indexed so far. */
  readonly ready: Promise<void>;
  /** Best first, at most `limit`. */
  search(query: string, limit: number): ReadonlyArray<WorkspaceEntry>;
  dispose(): void;
}

/** Files the fallback keeps at most (a bigger folder is cut, not refused). */
export const FALLBACK_MAX_FILES = 50_000;
/** The fallback list is listed again after this long, in the background. */
export const FALLBACK_REFRESH_MS = 10_000;

/** Folders the walk never enters (the git engine already skips what `.gitignore` ignores). */
const WALK_SKIP = new Set([".git", "node_modules"]);

// ---- ranking ----

const isBoundary = (char: string | undefined) =>
  char === undefined || char === "/" || char === "-" || char === "_" || char === "." || char === " ";

/**
 * Score of `term` as a subsequence of `path` (both lower case), or -1 when it is not one. Consecutive
 * characters, matches at the start of a segment and matches in the last segment (the name) count
 * more; long paths count less.
 */
export function scoreTerm(path: string, term: string): number {
  if (term === "") return 0;
  const nameStart = path.lastIndexOf("/") + 1;
  // Whole term inside the name, or inside the path: the strongest signals.
  const inName = path.indexOf(term, nameStart);
  if (inName !== -1) return 1000 + (inName === nameStart ? 200 : 0) - path.length;
  const inPath = path.indexOf(term);
  if (inPath !== -1) return 600 + (isBoundary(path[inPath - 1]) ? 100 : 0) - path.length;
  let score = 0;
  let from = 0;
  let previous = -2;
  for (const char of term) {
    const at = path.indexOf(char, from);
    if (at === -1) return -1;
    score += at === previous + 1 ? 15 : 1;
    if (isBoundary(path[at - 1])) score += 10;
    if (at >= nameStart) score += 5;
    previous = at;
    from = at + 1;
  }
  return score - path.length;
}

/** Score of a whole query (terms split by spaces, all must match), or -1. */
export function scoreEntry(path: string, query: string): number {
  const lower = path.toLowerCase();
  let total = 0;
  for (const term of query.toLowerCase().split(/\s+/)) {
    if (term === "") continue;
    const score = scoreTerm(lower, term);
    if (score < 0) return -1;
    total += score;
  }
  return total;
}

/** Ranks `entries` against `query`. An empty query keeps the shallowest first. */
export function rankEntries(
  entries: ReadonlyArray<WorkspaceEntry>,
  query: string,
  limit: number,
): ReadonlyArray<WorkspaceEntry> {
  const trimmed = query.trim();
  if (trimmed === "") {
    const depth = (path: string) => path.split("/").length;
    return [...entries]
      .sort((a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path))
      .slice(0, limit);
  }
  const scored: Array<{ entry: WorkspaceEntry; score: number }> = [];
  for (const entry of entries) {
    const score = scoreEntry(entry.path, trimmed);
    if (score >= 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));
  return scored.slice(0, limit).map((item) => item.entry);
}

/** The files plus every folder above them. */
export function withFolders(files: ReadonlyArray<string>): WorkspaceEntry[] {
  const dirs = new Set<string>();
  const entries: WorkspaceEntry[] = [];
  for (const file of files) {
    entries.push({ path: file, kind: "file" });
    let cut = file.lastIndexOf("/");
    while (cut > 0) {
      const dir = file.slice(0, cut);
      if (dirs.has(dir)) break;
      dirs.add(dir);
      cut = dir.lastIndexOf("/");
    }
  }
  for (const dir of dirs) entries.push({ path: dir, kind: "dir" });
  return entries;
}

// ---- listing ----

/** `git ls-files`: tracked and untracked files, without the ignored ones. `undefined` outside a repo. */
export async function gitFiles(root: string, env: Env): Promise<string[] | undefined> {
  const result = await runGit(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    env,
    timeoutMs: 20_000,
  });
  if (result.code !== 0) return undefined;
  const files = new Set<string>();
  for (const path of result.stdout.split("\0")) {
    if (path !== "") files.add(path);
    if (files.size >= FALLBACK_MAX_FILES) break;
  }
  return [...files];
}

/** Every file under `root` (skipping `.git` and `node_modules`), up to the cap. */
export async function walkFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const pending = [""];
  while (pending.length > 0 && files.length < FALLBACK_MAX_FILES) {
    const dir = pending.shift() ?? "";
    let children: Dirent<string>[];
    try {
      children = await readdir(join(root, dir), { withFileTypes: true, encoding: "utf8" });
    } catch {
      continue;
    }
    for (const child of children) {
      const path = dir === "" ? child.name : `${dir}/${child.name}`;
      if (child.isDirectory()) {
        if (!WALK_SKIP.has(child.name)) pending.push(path);
      } else if (child.isFile()) files.push(path);
    }
  }
  return files.slice(0, FALLBACK_MAX_FILES);
}

/** The fallback index: lists once, then again in the background when the list is old. */
export function createGitIndex(root: string, env: Env, now: () => number = Date.now): SearchIndex {
  let entries: ReadonlyArray<WorkspaceEntry> = [];
  let listedAt = 0;
  let listing: Promise<void> | undefined;
  let disposed = false;
  const list = () => {
    listing ??= (async () => {
      const files = (await gitFiles(root, env)) ?? (await walkFiles(root));
      if (!disposed) {
        entries = withFolders(files);
        listedAt = now();
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        listing = undefined;
      });
    return listing;
  };
  const ready = list();
  return {
    engine: "git",
    ready,
    search(query, limit) {
      if (listedAt !== 0 && now() - listedAt > FALLBACK_REFRESH_MS) void list();
      return rankEntries(entries, query, limit);
    },
    dispose() {
      disposed = true;
      entries = [];
    },
  };
}
