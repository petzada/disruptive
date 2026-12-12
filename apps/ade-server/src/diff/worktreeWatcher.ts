/**
 * Watches a worktree for the diff screen (`git.changed`, spec m1/05): file writes anywhere in it and
 * the git state (`HEAD` and `index` in its git dir, which for a linked worktree is outside it), with a
 * debounce. Changes inside `.git/` other than `HEAD`/`index` are dropped; the caller filters the
 * paths `.gitignore` ignores (`onChange` gets the changed paths, or `git: true`).
 */
import { type FSWatcher, watch } from "node:fs";

export interface WorktreeChange {
  /** Paths relative to the worktree, with `/` (empty when only the git state changed). */
  readonly paths: ReadonlyArray<string>;
  /** `HEAD` or the index changed (commit, checkout, stage...). */
  readonly git: boolean;
  /** More paths changed than were kept (`maxPaths`). */
  readonly overflow: boolean;
}

export interface WorktreeWatcherOptions {
  /** The worktree folder (watched recursively). */
  readonly root: string;
  /** Its git dir (watched for `HEAD` and `index`), when it is not `<root>/.git`. */
  readonly gitDir?: string;
  /** Quiet time before `onChange`. */
  readonly debounceMs: number;
  /** Longest wait under constant writes. Default 4 × `debounceMs`. */
  readonly maxWaitMs?: number;
  /** Paths kept per batch. Default 200. */
  readonly maxPaths?: number;
  readonly onChange: (change: WorktreeChange) => void;
  /** A watcher failed (it is closed); the others keep going. */
  readonly onError?: (error: unknown) => void;
}

export interface WorktreeWatcher {
  readonly close: () => void;
}

const GIT_STATE = new Set(["HEAD", "index"]);

/** Whether a path relative to the worktree is a change the diff cares about, and how. */
export function classify(path: string): "file" | "git" | "skip" {
  const normalized = path.replaceAll("\\", "/");
  if (normalized === "" || normalized === ".git") return "skip";
  if (normalized.startsWith(".git/")) return GIT_STATE.has(normalized.slice(5)) ? "git" : "skip";
  return "file";
}

export function watchWorktree(options: WorktreeWatcherOptions): WorktreeWatcher {
  const maxPaths = options.maxPaths ?? 200;
  const maxWaitMs = options.maxWaitMs ?? options.debounceMs * 4;
  const watchers: Array<FSWatcher> = [];
  let paths = new Set<string>();
  let git = false;
  let overflow = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstAt = 0;
  let closed = false;

  const flush = () => {
    timer = null;
    if (closed) return;
    const change: WorktreeChange = { paths: [...paths], git, overflow };
    paths = new Set();
    git = false;
    overflow = false;
    options.onChange(change);
  };

  const schedule = () => {
    const now = Date.now();
    if (timer === null) firstAt = now;
    else clearTimeout(timer);
    const wait = Math.max(0, Math.min(options.debounceMs, firstAt + maxWaitMs - now));
    timer = setTimeout(flush, wait);
  };

  const onFile = (filename: string | Buffer | null) => {
    if (closed) return;
    if (filename === null) {
      overflow = true;
      schedule();
      return;
    }
    const path = filename.toString().replaceAll("\\", "/");
    const kind = classify(path);
    if (kind === "skip") return;
    if (kind === "git") git = true;
    else if (paths.size < maxPaths) paths.add(path);
    else overflow = true;
    schedule();
  };

  const onGit = (filename: string | Buffer | null) => {
    if (closed) return;
    if (filename !== null && !GIT_STATE.has(filename.toString())) return;
    git = true;
    schedule();
  };

  const add = (make: () => FSWatcher) => {
    const watcher = make();
    watcher.on("error", (error) => {
      watcher.close();
      options.onError?.(error);
    });
    watchers.push(watcher);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    for (const watcher of watchers) watcher.close();
    watchers.length = 0;
  };

  try {
    try {
      add(() => watch(options.root, { recursive: true, persistent: false }, (_event, filename) => onFile(filename)));
    } catch {
      // No recursive watch on this platform: at least the top folder.
      add(() => watch(options.root, { persistent: false }, (_event, filename) => onFile(filename)));
    }
    if (options.gitDir !== undefined) {
      const gitDir = options.gitDir;
      add(() => watch(gitDir, { persistent: false }, (_event, filename) => onGit(filename)));
    }
  } catch (error) {
    close();
    throw error;
  }
  return { close };
}
