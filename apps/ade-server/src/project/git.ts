/**
 * The few git commands projects need, run as child processes. Never logs arguments or environment:
 * a clone carries the GitHub token in its environment (`GIT_CONFIG_*`), never in the URL or args.
 */
import { spawn } from "node:child_process";

import { killProcessTree } from "../terminal/BunPtyAdapter.ts";
import { makeLineSplitter, overallPercent, parseGitCloneProgressLine } from "./gitCloneProgress.ts";
import { withoutRemoteUrlCredentials } from "./paths.ts";

export type Env = Readonly<Record<string, string | undefined>>;

export interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Keeps only the end of long stderr output, for error messages. */
const STDERR_TAIL = 4000;

/** Variables that would point git at another repository, or inject config, from the parent process. */
const INHERITED_GIT_VARS =
  /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_PARAMETERS)$/;

/** Environment for git: the parent's, without repository overrides, never prompting. */
export function gitEnv(base: Env, extra: Env = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !INHERITED_GIT_VARS.test(key)) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) env[key] = value;
  return env;
}

/**
 * Config for one git process, passed by environment so it never reaches the command line or a
 * config file: `http.<url>.extraHeader` with the token, scoped to GitHub.
 */
export function gitHubAuthEnv(token: string): Env {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

interface RunOptions {
  readonly cwd?: string;
  /** Base environment (usually `process.env`); repository overrides are dropped. */
  readonly env: Env;
  /** Set after the cleanup, e.g. `gitHubAuthEnv(token)`. */
  readonly extraEnv?: Env;
  readonly onStderr?: (chunk: string) => void;
  /** Aborting kills git and everything it started (`git-remote-https`...); it resolves once git exits. */
  readonly signal?: AbortSignal;
}

/** Runs `git <args>`. A missing git binary resolves with code -1 instead of throwing. */
export function runGit(args: ReadonlyArray<string>, options: RunOptions): Promise<GitResult> {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (result: GitResult) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    const child = spawn("git", [...args], {
      cwd: options.cwd,
      env: gitEnv(options.env, options.extraEnv),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
      options.onStderr?.(chunk);
    });
    const abort = () => {
      if (child.pid !== undefined) void killProcessTree(child.pid);
      else child.kill();
    };
    if (options.signal?.aborted === true) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
    const finish = (result: GitResult) => {
      options.signal?.removeEventListener("abort", abort);
      done(result);
    };
    child.on("error", (error) => finish({ code: -1, stdout, stderr: stderr || String(error.message) }));
    child.on("close", (code) => finish({ code: code ?? -1, stdout, stderr }));
  });
}

export interface GitInfo {
  readonly isRepository: boolean;
  readonly defaultBranch?: string;
  readonly remoteUrl?: string;
}

const firstLine = (text: string) => text.split(/\r?\n/, 1)[0]?.trim() ?? "";

/**
 * Whether `dir` is inside a git work tree, its default branch (`origin/HEAD`, else `main`, else
 * `master`, else the checked-out branch) and the URL of `origin` without credentials.
 */
export async function readGitInfo(dir: string, env: Env): Promise<GitInfo> {
  const git = (...args: string[]) => runGit(args, { cwd: dir, env });
  const inside = await git("rev-parse", "--is-inside-work-tree");
  if (inside.code !== 0 || firstLine(inside.stdout) !== "true") return { isRepository: false };

  const remote = await git("config", "--get", "remote.origin.url");
  const remoteUrl = remote.code === 0 ? withoutRemoteUrlCredentials(firstLine(remote.stdout)) : "";

  let defaultBranch = "";
  const originHead = await git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD");
  if (originHead.code === 0) defaultBranch = firstLine(originHead.stdout).replace(/^origin\//, "");
  for (const candidate of ["main", "master"]) {
    if (defaultBranch !== "") break;
    for (const ref of [`refs/heads/${candidate}`, `refs/remotes/origin/${candidate}`]) {
      const exists = await git("rev-parse", "--verify", "--quiet", ref);
      if (exists.code === 0) {
        defaultBranch = candidate;
        break;
      }
    }
  }
  if (defaultBranch === "") {
    const head = await git("symbolic-ref", "--quiet", "--short", "HEAD");
    if (head.code === 0) defaultBranch = firstLine(head.stdout);
  }

  return {
    isRepository: true,
    ...(defaultBranch === "" ? {} : { defaultBranch }),
    ...(remoteUrl === "" ? {} : { remoteUrl }),
  };
}

export type CloneProgressPhase = "counting" | "receiving" | "resolving" | "checkout";

/**
 * `git clone --progress <url> <dest>`. `onProgress` gets the whole-clone percent (never decreasing) and
 * the stage, only when either changes.
 */
export async function cloneRepository(options: {
  readonly url: string;
  readonly dest: string;
  readonly env: Env;
  readonly extraEnv?: Env;
  readonly onProgress: (phase: CloneProgressPhase, percent: number) => void;
  readonly signal?: AbortSignal;
}): Promise<GitResult> {
  let last = "";
  // Counting has sub-steps (enumerate, count, compress) that each restart at 0%: the bar never goes back.
  let highest = 0;
  const splitter = makeLineSplitter((line) => {
    const parsed = parseGitCloneProgressLine(line);
    if (parsed === null) return;
    highest = Math.max(highest, overallPercent(parsed.stage, parsed.percent));
    const percent = highest;
    const key = `${parsed.stage}:${percent}`;
    if (key === last) return;
    last = key;
    options.onProgress(parsed.stage, percent);
  });
  const result = await runGit(["clone", "--progress", "--", options.url, options.dest], {
    env: options.env,
    ...(options.extraEnv === undefined ? {} : { extraEnv: options.extraEnv }),
    onStderr: splitter.push,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  splitter.flush();
  return result;
}
