/**
 * `project.detect`: finds git repositories under a few folders (spec m1/01 §Detectar).
 *
 * Walks each root down to `maxDepth` levels (the root is level 0) and reads the directory entries
 * only: a folder with a `.git` directory is a repository, and the walk does not go inside it (so
 * submodules and nested `.git` are not suggested). Worktrees and submodules (a `.git` file) are not
 * suggested either. `node_modules`, `.git`, `reference` and hidden folders (`.name`) are never entered,
 * and symlinks are not followed. After `timeoutMs` the walk stops and returns what it found so far.
 * `origin` comes from `.git/config`, read directly, without spawning git.
 */
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { folderName, pathKey, withoutRemoteUrlCredentials } from "./paths.ts";

export const DEFAULT_DETECT_DEPTH = 3;

/** The spec asks for under 5 s on 3 typical roots: stop walking at 4 s and answer with what was found. */
export const DEFAULT_DETECT_TIMEOUT_MS = 4000;

/** Folder names never entered (compared case-insensitively). */
export const IGNORED_FOLDERS: ReadonlySet<string> = new Set(["node_modules", ".git", "reference", "$recycle.bin"]);

/** Directory reads in flight at once. */
const CONCURRENCY = 32;

export interface DetectedRepository {
  readonly path: string;
  readonly name: string;
  readonly remoteUrl?: string;
}

export interface DetectOptions {
  readonly maxDepth?: number;
  /** `pathKey`s to leave out (projects already added). */
  readonly exclude?: ReadonlySet<string>;
  readonly platform?: NodeJS.Platform;
  /** Stop walking after this many ms. Default `DEFAULT_DETECT_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
}

/** Folders the walk never enters: the ignored names and hidden folders. */
export function isSkippedFolder(name: string): boolean {
  return name.startsWith(".") || IGNORED_FOLDERS.has(name.toLowerCase());
}

/** URL of `[remote "origin"]` in a git config file, if any. */
export function originUrlFromConfig(config: string): string | undefined {
  let inOrigin = false;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
      continue;
    }
    if (!inOrigin) continue;
    const match = /^url\s*=\s*(.+)$/i.exec(line);
    if (match?.[1]) return withoutRemoteUrlCredentials(match[1].replace(/^"(.*)"$/, "$1"));
  }
  return undefined;
}

function makeLimiter(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <A>(task: () => Promise<A>): Promise<A> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

export async function detectRepositories(
  roots: ReadonlyArray<string>,
  options: DetectOptions = {},
): Promise<Array<DetectedRepository>> {
  const maxDepth = options.maxDepth ?? DEFAULT_DETECT_DEPTH;
  const platform = options.platform ?? process.platform;
  const exclude = options.exclude ?? new Set<string>();
  const limit = makeLimiter(CONCURRENCY);
  const found = new Map<string, string>();
  const visited = new Set<string>();
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_DETECT_TIMEOUT_MS);

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (Date.now() > deadline) return;
    const key = pathKey(dir, platform);
    if (visited.has(key)) return;
    visited.add(key);
    let entries: Array<Dirent>;
    try {
      entries = await limit(() => readdir(dir, { withFileTypes: true }));
    } catch {
      return; // Missing, not a folder, or no permission.
    }
    if (entries.some((entry) => entry.name === ".git" && entry.isDirectory())) {
      if (!found.has(key)) found.set(key, dir);
      return;
    }
    if (depth >= maxDepth) return;
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && !isSkippedFolder(entry.name))
        .map((entry) => walk(join(dir, entry.name), depth + 1)),
    );
  };

  await Promise.all(roots.map((root) => walk(root, 0)));

  const repositories = await Promise.all(
    [...found.entries()]
      .filter(([key]) => !exclude.has(key))
      .map(async ([, path]): Promise<DetectedRepository> => {
        const config = await readFile(join(path, ".git", "config"), "utf8").catch(() => "");
        const remoteUrl = originUrlFromConfig(config);
        const name = folderName(path, platform);
        return remoteUrl === undefined ? { path, name } : { path, name, remoteUrl };
      }),
  );
  return repositories.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}
