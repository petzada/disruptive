/**
 * Git steps of a new thread (spec m1/02 §Criação, items 4–5): fetch `origin`, find where the branch
 * starts, list the `dsr/*` branches and create the worktree. Everything through the system `git`.
 *
 * The order of the default branch (`origin/HEAD`, then `origin/main`, then `origin/master`; locally
 * `main`, `master`, the checked-out branch, then `HEAD`) follows T3 Code (v0.1.15,
 * apps/server/src/orchestration-v2/ThreadLaunchService.ts `resolveBaseRef` and
 * apps/server/src/vcs/GitVcsDriverCore.ts `resolveDefaultBranchName`), rewritten over plain git calls.
 */
import { DEFAULT_GIT_TIMEOUT_MS, type Env, type GitRunResult, runGit } from "./runGit.ts";

/** A git command that failed. `stderr` is what git said (the end of it). */
export class GitCommandFailed extends Error {
  override readonly name = "GitCommandFailed";
  constructor(readonly stderr: string) {
    super(stderr);
  }
}

export interface GitContext {
  readonly env: Env;
  /** Limit of each ordinary command. Default 60 s. */
  readonly timeoutMs?: number;
  /** Limit of `git fetch`. Default 120 s. */
  readonly fetchTimeoutMs?: number;
}

export const DEFAULT_FETCH_TIMEOUT_MS = 120_000;

const firstLine = (text: string) => text.split(/\r?\n/, 1)[0]?.trim() ?? "";

const git = (ctx: GitContext, cwd: string, args: ReadonlyArray<string>, timeoutMs?: number): Promise<GitRunResult> =>
  runGit(args, { cwd, env: ctx.env, timeoutMs: timeoutMs ?? ctx.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS });

const succeeds = async (ctx: GitContext, cwd: string, args: ReadonlyArray<string>) =>
  (await git(ctx, cwd, args)).code === 0;

const failure = (result: GitRunResult, fallback: string) =>
  new GitCommandFailed(result.stderr.trim() || `${fallback} (exit ${result.code})`);

/** Top folder of the work tree that contains `dir`, or `null` outside git. */
export async function repositoryRoot(ctx: GitContext, dir: string): Promise<string | null> {
  const result = await git(ctx, dir, ["rev-parse", "--show-toplevel"]);
  if (result.code !== 0) return null;
  const root = firstLine(result.stdout);
  return root === "" ? null : root;
}

/** Where the thread branch starts: the ref to pass to `worktree add` and the name shown as `baseRef`. */
export interface WorktreeBase {
  /** Full ref, e.g. `refs/remotes/origin/main`. */
  readonly startRef: string;
  /** Short name, e.g. `origin/main`, `main` or `HEAD`. */
  readonly baseRef: string;
  /** Set when `origin` exists but `git fetch` failed and an older copy of the branch was used. */
  readonly fetchError?: string;
}

const refExists = (ctx: GitContext, root: string, ref: string) =>
  succeeds(ctx, root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);

/** Default branch of `origin` among the fetched refs: `origin/HEAD`, then `main`, then `master`. */
async function remoteDefaultBranch(ctx: GitContext, root: string): Promise<string | null> {
  const head = await git(ctx, root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  const candidates: Array<string> = [];
  if (head.code === 0) {
    const name = firstLine(head.stdout).replace(/^refs\/remotes\/origin\//, "");
    if (name !== "" && name !== "HEAD") candidates.push(name);
  }
  candidates.push("main", "master");
  for (const name of candidates) {
    if (await refExists(ctx, root, `refs/remotes/origin/${name}`)) return name;
  }
  return null;
}

/** Local start without a remote: `main`, `master`, the checked-out branch, else the `HEAD` commit. */
async function localBase(ctx: GitContext, root: string): Promise<WorktreeBase | null> {
  for (const name of ["main", "master"]) {
    if (await refExists(ctx, root, `refs/heads/${name}`)) return { startRef: `refs/heads/${name}`, baseRef: name };
  }
  const current = await git(ctx, root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = current.code === 0 ? firstLine(current.stdout) : "";
  if (branch !== "" && (await refExists(ctx, root, `refs/heads/${branch}`))) {
    return { startRef: `refs/heads/${branch}`, baseRef: branch };
  }
  if (await refExists(ctx, root, "HEAD")) return { startRef: "HEAD", baseRef: "HEAD" };
  return null;
}

/**
 * With `origin`: `git fetch origin --prune`, then `origin/<default>`. If the fetch fails but the
 * branch was fetched before, starts from that copy (and reports `fetchError`); without it, throws.
 * Without `origin` (or a remote with no branches): the local base. `null` for a repository
 * without any commit (no worktree is possible there).
 */
export async function resolveWorktreeBase(ctx: GitContext, root: string): Promise<WorktreeBase | null> {
  const hasOrigin = await succeeds(ctx, root, ["remote", "get-url", "origin"]);
  if (hasOrigin) {
    const fetch = await git(ctx, root, ["fetch", "origin", "--prune"], ctx.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
    const branch = await remoteDefaultBranch(ctx, root);
    if (branch !== null) {
      return {
        startRef: `refs/remotes/origin/${branch}`,
        baseRef: `origin/${branch}`,
        ...(fetch.code === 0 ? {} : { fetchError: fetch.stderr.trim() || `git fetch (exit ${fetch.code})` }),
      };
    }
    if (fetch.code !== 0) throw failure(fetch, "git fetch origin");
  }
  return localBase(ctx, root);
}

/** Names of the local branches under `prefix` (`dsr/` → `["foo", "bar"]` for `dsr/foo`, `dsr/bar`). */
export async function listBranches(ctx: GitContext, root: string, prefix: string): Promise<ReadonlySet<string>> {
  const result = await git(ctx, root, ["for-each-ref", "--format=%(refname)", `refs/heads/${prefix}`]);
  if (result.code !== 0) throw failure(result, "git for-each-ref");
  const names = new Set<string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const ref = line.trim();
    const full = `refs/heads/${prefix}`;
    if (ref.startsWith(full)) names.add(ref.slice(full.length));
  }
  return names;
}

/**
 * `git worktree add --no-track -b <branch> <path> <startRef>`. `--no-track`: the new branch does not
 * track `origin/<default>`, so the first push sets its own upstream instead of pointing at the default.
 */
export async function addWorktree(
  ctx: GitContext,
  input: {
    readonly disableHooks?: boolean;
    readonly root: string;
    readonly branch: string;
    readonly path: string;
    readonly startRef: string;
  },
): Promise<void> {
  const result = await git(ctx, input.root, [
    ...(input.disableHooks ? ["-c", "core.hooksPath=/dev/null"] : []),
    "worktree",
    "add",
    "--no-track",
    "-b",
    input.branch,
    input.path,
    input.startRef,
  ]);
  if (result.code !== 0) throw failure(result, "git worktree add");
}
