/**
 * Git helpers of the thread life cycle (issue 1.2.3, spec m1/02 §Ciclo de vida): is a worktree clean,
 * does a branch have commits that exist nowhere else, remove a worktree safely, recreate it from its
 * branch, delete a branch, prune stale worktree metadata.
 *
 * The removal follows T3 Code (v0.1.15, apps/server/src/vcs/worktreeRemoval.ts `removeLinkedWorktree`),
 * rewritten over plain git calls and `node:fs`: Git for Windows before 2.54 follows NTFS junctions when
 * it deletes a worktree (a `node_modules` junction could take files of the main checkout with it), and
 * it drops the worktree metadata even when the delete stops halfway. So the checks Git would do are
 * made here, the files are deleted here without ever following a link, and only then Git drops the
 * metadata of the folder that is gone.
 *
 * Every removal is refused outside `allowedRoot` (the worktrees folder): nothing else is ever deleted.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { chmod, readdir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { DEFAULT_GIT_TIMEOUT_MS, type GitRunResult, runGit } from "./runGit.ts";
import { GitCommandFailed, type GitContext } from "./worktree.ts";

/** Git's removal of a big worktree (and our delete) can take a while. */
export const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;

/** The worktree has modified, staged or untracked files (ignored files do not count, as in Git). */
export class WorktreeHasChanges extends Error {
  override readonly name = "WorktreeHasChanges";
  constructor(readonly path: string) {
    super(`'${path}' contains modified or untracked files`);
  }
}

/** The removal was refused: not a linked worktree of the repository, locked, outside the worktrees folder... */
export class WorktreeRemovalRefused extends Error {
  override readonly name = "WorktreeRemovalRefused";
}

const git = (ctx: GitContext, cwd: string, args: ReadonlyArray<string>, timeoutMs?: number): Promise<GitRunResult> =>
  runGit(args, { cwd, env: ctx.env, timeoutMs: timeoutMs ?? ctx.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS });

const failure = (result: GitRunResult, fallback: string) =>
  new GitCommandFailed(result.stderr.trim() || `${fallback} (exit ${result.code})`);

const firstLine = (text: string) => text.split(/\r?\n/, 1)[0]?.trim() ?? "";

const isWindows = process.platform === "win32";

/** The real path, or the resolved one when it does not exist (or cannot be read). */
const real = (path: string) => {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
};

/** Same file system path (case-insensitive on Windows). */
export const samePath = (left: string, right: string) => {
  const a = real(left);
  const b = real(right);
  return isWindows ? a.toLowerCase() === b.toLowerCase() : a === b;
};

/** `child` is strictly inside `parent` (never `parent` itself). */
export const isInside = (parent: string, child: string) => {
  const from = real(parent);
  const to = real(child);
  const rel = relative(isWindows ? from.toLowerCase() : from, isWindows ? to.toLowerCase() : to);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/** Untracked files count even when `status.showUntrackedFiles=no` is configured. */
const STATUS_CONFIG = ["-c", "status.showUntrackedFiles=normal"];

/**
 * True when `git status` in the worktree shows nothing: no modified, staged or untracked file.
 * Ignored files (`node_modules`, build output) do not count, as in Git's own `worktree remove`.
 */
export async function isWorktreeClean(ctx: GitContext, path: string): Promise<boolean> {
  const result = await git(ctx, path, [...STATUS_CONFIG, "status", "--porcelain", "--ignore-submodules=none"]);
  if (result.code !== 0) throw failure(result, "git status");
  return result.stdout.trim() === "";
}

/** `refs/heads/<branch>` exists in the repository. */
export async function branchExists(ctx: GitContext, root: string, branch: string): Promise<boolean> {
  const result = await git(ctx, root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
  return result.code === 0;
}

/** `ref` names a commit in the repository. */
export async function refExists(ctx: GitContext, root: string, ref: string): Promise<boolean> {
  const result = await git(ctx, root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return result.code === 0;
}

/** `ancestor` is reachable from `descendant` (both must exist). */
export async function isAncestor(
  ctx: GitContext,
  root: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const result = await git(ctx, root, ["merge-base", "--is-ancestor", ancestor, descendant]);
  return result.code === 0;
}

/**
 * Commits of `refs/heads/<branch>` that are on no `origin/*` branch, nor (when given) reachable from
 * `headSha`, the head of the merged PR (a squash merge leaves the branch commits only there, and the
 * remote branch is often deleted after the merge). `0` = nothing would be lost by deleting the branch.
 */
export async function commitsOnlyLocal(
  ctx: GitContext,
  root: string,
  branch: string,
  headSha?: string,
): Promise<number> {
  const ref = `refs/heads/${branch}`;
  if (headSha !== undefined && /^[0-9a-f]{7,64}$/i.test(headSha) && (await refExists(ctx, root, headSha))) {
    if (await isAncestor(ctx, root, ref, headSha)) return 0;
  }
  const result = await git(ctx, root, ["rev-list", "--count", ref, "--not", "--remotes=origin"]);
  if (result.code !== 0) throw failure(result, "git rev-list");
  const count = Number(firstLine(result.stdout));
  return Number.isFinite(count) ? count : Number.POSITIVE_INFINITY;
}

/** Commit time (seconds since the epoch) of the tip of `refs/heads/<branch>`, or `null`. */
export async function branchTipTime(ctx: GitContext, root: string, branch: string): Promise<number | null> {
  const result = await git(ctx, root, ["log", "-1", "--format=%ct", `refs/heads/${branch}`]);
  if (result.code !== 0) return null;
  const seconds = Number(firstLine(result.stdout));
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** `refs/remotes/origin/<default>` (`origin/HEAD`, then `main`, then `master`), or `null`. */
export async function originDefaultRef(ctx: GitContext, root: string): Promise<string | null> {
  const head = await git(ctx, root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  const candidates: Array<string> = [];
  if (head.code === 0) {
    const name = firstLine(head.stdout).replace(/^refs\/remotes\/origin\//, "");
    if (name !== "" && name !== "HEAD") candidates.push(name);
  }
  candidates.push("main", "master");
  for (const name of candidates) {
    if (await refExists(ctx, root, `refs/remotes/origin/${name}`)) return `refs/remotes/origin/${name}`;
  }
  return null;
}

/** `git fetch origin` without `--prune` (the remote branches stay, so pushed commits are still known). */
export async function fetchOrigin(ctx: GitContext, root: string): Promise<boolean> {
  const hasOrigin = (await git(ctx, root, ["remote", "get-url", "origin"])).code === 0;
  if (!hasOrigin) return false;
  const result = await git(ctx, root, ["fetch", "origin"], ctx.fetchTimeoutMs ?? 120_000);
  return result.code === 0;
}

/** `git branch -D <branch>` (the caller checked that nothing would be lost). */
export async function deleteBranch(ctx: GitContext, root: string, branch: string): Promise<void> {
  const result = await git(ctx, root, ["branch", "-D", "--", branch]);
  if (result.code !== 0) throw failure(result, "git branch -D");
}

/** `git worktree prune`: drops the metadata of worktrees whose folder is gone. Never deletes files. */
export async function pruneWorktrees(ctx: GitContext, root: string): Promise<void> {
  const result = await git(ctx, root, ["worktree", "prune"]);
  if (result.code !== 0) throw failure(result, "git worktree prune");
}

/** `path` is a registered linked worktree (its `.git` is a file), with a readable work tree. */
export function looksLikeLinkedWorktree(path: string): boolean {
  try {
    return statSync(join(path, ".git")).isFile();
  } catch {
    return false;
  }
}

/**
 * Recreates the worktree of a thread at `path` (archived, then reopened): from the local branch when
 * it exists, else from `origin/<branch>` (a new local branch tracking it). Stale metadata of a folder
 * removed by hand is pruned first. Throws `GitCommandFailed` when neither branch exists.
 */
export async function recreateWorktree(
  ctx: GitContext,
  input: { readonly root: string; readonly branch: string; readonly path: string },
): Promise<"local" | "remote"> {
  await pruneWorktrees(ctx, input.root);
  if (await branchExists(ctx, input.root, input.branch)) {
    const result = await git(ctx, input.root, ["worktree", "add", input.path, input.branch]);
    if (result.code !== 0) throw failure(result, "git worktree add");
    return "local";
  }
  await fetchOrigin(ctx, input.root);
  const remoteRef = `refs/remotes/origin/${input.branch}`;
  if (!(await refExists(ctx, input.root, remoteRef))) {
    throw new GitCommandFailed(`branch '${input.branch}' not found locally nor on origin`);
  }
  const result = await git(ctx, input.root, [
    "worktree",
    "add",
    "--track",
    "-b",
    input.branch,
    input.path,
    `origin/${input.branch}`,
  ]);
  if (result.code !== 0) throw failure(result, "git worktree add");
  return "remote";
}

/** Deletes `path` and everything in it without following links: a link (or junction) is unlinked. */
async function deleteTree(path: string): Promise<void> {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    await unlinkOne(path);
    return;
  }
  for (const name of await readdir(path)) await deleteTree(join(path, name));
  await rmdir(path);
}

/** Unlinks a file or a link; read-only files (Windows) get write permission first. */
async function unlinkOne(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      try {
        // A directory link (junction) on Windows: rmdir removes the link, never what it points to.
        if (lstatSync(path).isSymbolicLink()) {
          await rmdir(path);
          return;
        }
        await chmod(path, 0o666);
        await unlink(path);
        return;
      } catch {
        // Fall through to the original error.
      }
    }
    throw error;
  }
}

export interface RemoveWorktreeInput {
  /** Main checkout of the repository (where the project is). `null`: taken from the worktree itself. */
  readonly root: string | null;
  readonly path: string;
  /** Removes even with uncommitted changes ("Remover mesmo assim"). Never removes a locked worktree. */
  readonly force: boolean;
  /** The worktrees folder: a path outside it is never deleted. */
  readonly allowedRoot: string;
}

/**
 * Removes a linked worktree of the repository: checks it (a registered linked worktree, not locked,
 * inside `allowedRoot`, and clean unless `force`), deletes its files (never following links, `.git`
 * last), then lets Git drop its metadata. The branch is kept.
 *
 * Throws `WorktreeHasChanges` (not clean, without `force`), `WorktreeRemovalRefused`, or
 * `GitCommandFailed`. A folder that is already gone just has its metadata pruned.
 */
export async function removeWorktree(ctx: GitContext, input: RemoveWorktreeInput): Promise<void> {
  // Nothing to delete: only stale metadata to drop.
  if (!existsSync(input.path)) {
    if (input.root !== null) await pruneWorktrees(ctx, input.root);
    return;
  }
  // Deleting through a link would only unlink the alias and leave the checkout.
  const worktreePath = real(input.path);
  if (!isInside(input.allowedRoot, worktreePath)) {
    throw new WorktreeRemovalRefused(`'${input.path}' resolves outside the worktrees folder`);
  }
  const gitFile = join(worktreePath, ".git");
  const notAWorktree = new WorktreeRemovalRefused(`'${worktreePath}' is not a linked working tree`);
  // A main checkout has a `.git` folder: never removed.
  if (!looksLikeLinkedWorktree(worktreePath)) throw notAWorktree;

  const output = async (cwd: string, args: ReadonlyArray<string>) => {
    const result = await git(ctx, cwd, args);
    if (result.code !== 0) throw notAWorktree;
    return firstLine(result.stdout);
  };
  const adminDir = resolve(worktreePath, await output(worktreePath, ["rev-parse", "--absolute-git-dir"]));
  const commonDir = resolve(worktreePath, await output(worktreePath, ["rev-parse", "--git-common-dir"]));
  if (input.root !== null) {
    const rootCommon = resolve(input.root, await output(input.root, ["rev-parse", "--git-common-dir"]));
    if (!samePath(rootCommon, commonDir)) throw notAWorktree;
  }
  // The admin directory is `<common>/worktrees/<name>`, and its `gitdir` points back to this `.git`.
  let pointsBack = false;
  try {
    const backlink = resolve(adminDir, readFileSync(join(adminDir, "gitdir"), "utf8").trim());
    pointsBack = basename(backlink) === ".git" && samePath(dirname(backlink), worktreePath);
  } catch {
    pointsBack = false;
  }
  if (!pointsBack || !samePath(dirname(adminDir), join(commonDir, "worktrees"))) throw notAWorktree;
  // Git counts the lock file's existence as a lock; a doubt refuses.
  const lockFile = join(adminDir, "locked");
  if (existsSync(lockFile)) throw new WorktreeRemovalRefused(`'${worktreePath}' is locked`);

  if (!input.force) {
    if (existsSync(join(adminDir, "modules"))) {
      throw new WorktreeRemovalRefused("working trees containing submodules cannot be removed");
    }
    if (!(await isWorktreeClean(ctx, worktreePath))) throw new WorktreeHasChanges(worktreePath);
  }

  // A file held open can stop the delete halfway, so `.git` goes last and a retry still finds the worktree.
  for (const entry of readdirSync(worktreePath)) {
    if (entry === ".git") continue;
    await deleteTree(join(worktreePath, entry));
  }
  await unlinkOne(gitFile);
  await rmdir(worktreePath);

  // The folder is gone: Git only drops the metadata. `--git-dir` because the cwd may have been inside it.
  const removed = await git(
    ctx,
    commonDir,
    [`--git-dir=${commonDir}`, "worktree", "remove", ...(input.force ? ["--force"] : []), "--", worktreePath],
    WORKTREE_REMOVE_TIMEOUT_MS,
  );
  if (removed.code !== 0) {
    const pruned = await git(ctx, commonDir, [`--git-dir=${commonDir}`, "worktree", "prune"]);
    if (pruned.code !== 0) throw failure(removed, "git worktree remove");
  }
}
