/**
 * The git side of "Enviar alterações" (spec m1/07 §Commit, push e PR), over the system `git`:
 * status, the diff that feeds the generated messages, `git add -A`, commit and push, with the
 * failures sorted into the typed cards of the contract (hook failed, push refused, non-fast-forward).
 *
 * The push authenticates with the GitHub token through the environment of that one process
 * (`GIT_CONFIG_KEY_0=http.https://github.com/.extraHeader`, as `project.clone` does): never in the
 * URL, the arguments, `.git/config` or the logs, and every message is scrubbed of it.
 *
 * Inspired by T3 Code (v0.1.15, apps/server/src/git/GitManager.ts, the commit/push/PR steps of its
 * stacked actions), rewritten over plain git calls without stacks, other forges or hook approval.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { GitError, HookFailed, PushNonFastForward, PushRejected } from "@disruptive/contracts";

import { gitHubAuthEnv } from "../project/git.ts";
import { DEFAULT_GIT_TIMEOUT_MS, type Env, type GitRunResult, runGit } from "./runGit.ts";
import { type ParsedStatus, parsePorcelainV2 } from "./status.ts";

export interface ShipGitContext {
  readonly env: Env;
  /** Limit of each ordinary command. Default 60 s. */
  readonly timeoutMs?: number;
  /** Limit of `git push` and of `git commit` (hooks may run tests). Default 120 s. */
  readonly longTimeoutMs?: number;
}

export const DEFAULT_LONG_TIMEOUT_MS = 120_000;
/** End of the hook output kept in `HookFailed`. */
const OUTPUT_TAIL = 4000;

const firstLine = (text: string) => text.split(/\r?\n/, 1)[0]?.trim() ?? "";

const git = (
  ctx: ShipGitContext,
  cwd: string,
  args: ReadonlyArray<string>,
  extra: { readonly extraEnv?: Env; readonly long?: boolean } = {},
): Promise<GitRunResult> =>
  runGit(args, {
    cwd,
    env: ctx.env,
    ...(extra.extraEnv === undefined ? {} : { extraEnv: extra.extraEnv }),
    timeoutMs: extra.long ? (ctx.longTimeoutMs ?? DEFAULT_LONG_TIMEOUT_MS) : (ctx.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS),
  });

/** Replaces the token (and its Basic form) wherever it shows up. */
export function scrub(text: string, token: string | null): string {
  if (token === null || token === "") return text;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return text.split(token).join("***").split(basic).join("***");
}

const gitError = (result: GitRunResult, what: string, token: string | null = null) =>
  new GitError({ stderr: scrub(result.stderr.trim() || `${what} (exit ${result.code})`, token) });

/** Runs `args` and returns stdout, or throws `GitError`. */
async function output(ctx: ShipGitContext, cwd: string, args: ReadonlyArray<string>, extraEnv?: Env) {
  const result = await git(ctx, cwd, args, extraEnv === undefined ? {} : { extraEnv });
  if (result.code !== 0) throw gitError(result, `git ${args[0] ?? ""}`);
  return result.stdout;
}

export async function readStatus(ctx: ShipGitContext, cwd: string): Promise<ParsedStatus> {
  const stdout = await output(ctx, cwd, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]);
  return parsePorcelainV2(stdout);
}

/** URL of `origin` as written in the config (no `insteadOf` rewriting), or `null`. */
export async function originUrl(ctx: ShipGitContext, cwd: string): Promise<string | null> {
  const result = await git(ctx, cwd, ["config", "--get", "remote.origin.url"]);
  const url = result.code === 0 ? firstLine(result.stdout) : "";
  return url === "" ? null : url;
}

/** Whether `ref` names a commit. */
export async function refExists(ctx: ShipGitContext, cwd: string, ref: string): Promise<boolean> {
  return (await git(ctx, cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).code === 0;
}

export async function headSha(ctx: ShipGitContext, cwd: string): Promise<string> {
  return firstLine(await output(ctx, cwd, ["rev-parse", "HEAD"]));
}

/** Commits in `HEAD` that `base` lacks; 0 when `base` does not resolve. */
export async function commitsSince(ctx: ShipGitContext, cwd: string, base: string): Promise<number> {
  if (!(await refExists(ctx, cwd, base))) return 0;
  const result = await git(ctx, cwd, ["rev-list", "--count", `${base}..HEAD`]);
  return result.code === 0 ? Number(firstLine(result.stdout)) || 0 : 0;
}

/** Subjects and bodies of the commits `base..HEAD` (newest first), for the PR text. */
export async function commitLog(ctx: ShipGitContext, cwd: string, base: string): Promise<ReadonlyArray<string>> {
  if (!(await refExists(ctx, cwd, base))) return [];
  const stdout = await output(ctx, cwd, ["log", "--no-merges", "--format=%B%x00", `${base}..HEAD`]);
  return stdout
    .split("\0")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/** `git merge-base HEAD <base>`, or `base` itself when there is none. */
export async function mergeBase(ctx: ShipGitContext, cwd: string, base: string): Promise<string> {
  const result = await git(ctx, cwd, ["merge-base", "HEAD", base]);
  const sha = result.code === 0 ? firstLine(result.stdout) : "";
  return sha === "" ? base : sha;
}

export interface ChangeSnapshot {
  readonly stat: string;
  readonly patch: string;
}

/**
 * The diff of everything in the worktree (staged, unstaged and untracked) against each of `bases`,
 * without touching the real index: `git add -A` runs on a temporary index (`GIT_INDEX_FILE`) read
 * from `HEAD`. So `git.prepareShip` has no side effect.
 */
export async function snapshotChanges(
  ctx: ShipGitContext,
  cwd: string,
  bases: ReadonlyArray<string>,
): Promise<ReadonlyArray<ChangeSnapshot>> {
  const indexFile = join(tmpdir(), `disruptive-ship-${randomUUID()}.index`);
  const extraEnv: Env = { GIT_INDEX_FILE: indexFile };
  try {
    await output(ctx, cwd, ["read-tree", "HEAD"], extraEnv);
    await output(ctx, cwd, ["add", "-A"], extraEnv);
    const snapshots: Array<ChangeSnapshot> = [];
    for (const base of bases) {
      const stat = await output(ctx, cwd, ["diff", "--cached", "--no-color", "--stat=200", base], extraEnv);
      const patch = await output(
        ctx,
        cwd,
        ["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", base],
        extraEnv,
      );
      snapshots.push({ stat: stat.trimEnd(), patch: patch.trimEnd() });
    }
    return snapshots;
  } finally {
    await rm(indexFile, { force: true }).catch(() => undefined);
  }
}

export async function stageAll(ctx: ShipGitContext, cwd: string): Promise<void> {
  await output(ctx, cwd, ["add", "-A"]);
}

/** Folder of the hooks: `core.hooksPath` (relative to the worktree), else `<git-common-dir>/hooks`. */
async function hooksDir(ctx: ShipGitContext, cwd: string): Promise<string | null> {
  const configured = await git(ctx, cwd, ["config", "--get", "core.hooksPath"]);
  const path = configured.code === 0 ? firstLine(configured.stdout) : "";
  if (path !== "") return isAbsolute(path) ? path : join(cwd, path);
  const result = await git(ctx, cwd, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]);
  const dir = result.code === 0 ? firstLine(result.stdout) : "";
  return dir === "" ? null : dir;
}

/** The hooks among `names` that exist in this repository. */
async function existingHooks(ctx: ShipGitContext, cwd: string, names: ReadonlyArray<string>) {
  const dir = await hooksDir(ctx, cwd);
  if (dir === null) return [];
  return names.filter((name) => existsSync(join(dir, name)));
}

const tail = (text: string) => text.trim().slice(-OUTPUT_TAIL);

/** `git commit -m <message>`; a failure with a commit hook in place is `HookFailed` (with its output). */
export async function commit(ctx: ShipGitContext, cwd: string, message: string): Promise<string> {
  const result = await git(ctx, cwd, ["commit", "--quiet", "-m", message], { long: true });
  if (result.code !== 0) {
    const hooks = await existingHooks(ctx, cwd, ["pre-commit", "prepare-commit-msg", "commit-msg"]);
    if (hooks.length > 0 && !result.timedOut) {
      throw new HookFailed({ hook: hooks.join(", "), output: tail(`${result.stdout}\n${result.stderr}`) });
    }
    throw gitError(result, "git commit");
  }
  return headSha(ctx, cwd);
}

const NON_FAST_FORWARD = /\[rejected\][^\n]*\((non-fast-forward|fetch first|stale info)\)/;
const REJECTED = /\[(remote )?rejected\]/;

/**
 * `git push -u origin <branch>`, with the token (when there is one) only in this process's
 * environment. Sorts the failures: non-fast-forward (pull or rebase), refused by the remote, or a
 * `pre-push` hook. Everything leaves scrubbed of the token.
 */
export async function push(ctx: ShipGitContext, cwd: string, branch: string, token: string | null): Promise<void> {
  const extraEnv = token === null ? undefined : gitHubAuthEnv(token);
  const result = await git(ctx, cwd, ["push", "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`], {
    long: true,
    ...(extraEnv === undefined ? {} : { extraEnv }),
  });
  if (result.code === 0) return;
  const stderr = scrub(result.stderr.trim(), token);
  if (NON_FAST_FORWARD.test(stderr)) throw new PushNonFastForward({ stderr });
  if (REJECTED.test(stderr)) throw new PushRejected({ stderr });
  if (!result.timedOut && (await existingHooks(ctx, cwd, ["pre-push"])).length > 0) {
    throw new HookFailed({ hook: "pre-push", output: tail(scrub(`${result.stdout}\n${result.stderr}`, token)) });
  }
  throw gitError(result, "git push", token);
}
