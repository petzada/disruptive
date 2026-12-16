import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerConfig } from "../config.ts";
import { guardArgs, safeCheckout } from "./guard.ts";

type Run = { runId: string; sessionId: string; signal: AbortSignal };
type Operation = { repo: string } & (
  | { action: "clone" | "fetch" }
  | { action: "push"; branch: string }
  | { action: "commit"; message: string }
);
export type GitClient = (operation: Operation) => Promise<{ ok: boolean; stderr: string }>;

// Only the Git child gets this transient variable. No interpolation in argv,
// persistence on "store", inherited tracing, interactive prompt or raw diagnostics.
const helper =
  '!f() { if test "$1" = get; then printf \'username=x-disruptive\\npassword=%s\\n\' "$RUNNER_GIT_PASSWORD"; fi; }; f';
const failed = { ok: false, stderr: "git_failed" };
const denied = { ok: false, stderr: "git_denied" };

export function gitClient(config: RunnerConfig, run: Run, root: string): GitClient {
  const base = new URL("/git/", config.url.replace(/^ws/, "http"));
  async function git(cwd: string, args: string[], token?: string, listing = false) {
    const child = Bun.spawn(
      ["git", ...guardArgs(base), ...(token ? ["-c", `credential.${base.href}.helper=${helper}`] : []), ...args],
      {
        cwd,
        signal: run.signal,
        stdin: "ignore",
        stdout: listing ? "pipe" : "ignore",
        stderr: "ignore",
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_CEILING_DIRECTORIES: root,
          ...(token ? { RUNNER_GIT_PASSWORD: token } : {}),
        },
      },
    );
    const output = listing ? await new Response(child.stdout).text() : "";
    if ((await child.exited) !== 0) throw new Error("git_failed");
    return output;
  }

  return async (op) => {
    try {
      if (
        run.signal.aborted ||
        !/^[a-z0-9_-][a-z0-9_.-]*\/[a-z0-9_-][a-z0-9_.-]*$/.test(op.repo) ||
        op.repo.includes("..") ||
        op.repo.endsWith(".git")
      )
        return denied;
      const remote = `${base.href + op.repo}.git`;
      await mkdir(root, { recursive: true });
      const parent = await realpath(root);
      const dir = join(parent, op.repo.replace("/", "@"));
      if (op.action !== "clone") {
        if ((await realpath(dir)) !== dir || (await realpath(join(dir, ".git"))) !== join(dir, ".git")) return denied;
        if (
          !safeCheckout(await git(dir, ["config", "--local", "--no-includes", "--list", "-z"], undefined, true), remote)
        )
          return denied;
      }
      let args: string[];
      switch (op.action) {
        case "clone":
          args = ["clone", "--no-recurse-submodules", "--", remote, dir];
          break;
        case "fetch":
          args = ["fetch", "--no-recurse-submodules", "--", remote];
          break;
        case "push":
          if (!/^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/.test(op.branch)) return denied;
          args = ["push", "--recurse-submodules=no", "--", remote, `HEAD:refs/heads/${op.branch}`];
          break;
        case "commit":
          await git(dir, ["-c", "user.name=disruptive", "-c", "user.email=bot@localhost", "commit", "-m", op.message]);
          return { ok: true, stderr: "" };
        default:
          return denied;
      }
      const response = await fetch(new URL("credential", base), {
        method: "POST",
        redirect: "error",
        signal: run.signal,
        headers: {
          Authorization: `Bearer ${config.credential}`,
          "X-Instance-Id": config.instanceId,
          "X-Run-Id": run.runId,
          "X-Session-Id": run.sessionId,
        },
      });
      if (!response.ok) return denied;
      const { token, expiresAt } = (await response.json()) as { token: unknown; expiresAt: unknown };
      if (
        typeof token !== "string" ||
        !/^[\w-]+\.[\w-]+$/.test(token) ||
        typeof expiresAt !== "number" ||
        expiresAt <= Date.now() ||
        expiresAt > Date.now() + 21600000
      )
        return denied;
      await git(op.action === "clone" ? parent : dir, args, token);
      return { ok: true, stderr: "" };
    } catch {
      return failed;
    }
  };
}
