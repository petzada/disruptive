/**
 * `git.*` against real repositories: a bare "remote" that the project reaches through
 * `url.<bare>.insteadOf https://github.com/acme/app.git` (so the origin is a GitHub URL, but the push
 * lands in the local bare repository), a fake GitHub API (`fakeFetch`) and a fake text generator.
 * No network, no model.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Thread } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

import { makeGitHubClient } from "../github/client.ts";
import { type FakeAnswer, fakeFetch, runCapturingLogs } from "../github/testing.ts";
import { EventStore } from "../persistence/EventStore.ts";
import { layerServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { gitEnv } from "../project/git.ts";
import * as ProjectServiceModule from "../project/ProjectService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import {
  type CommitMessageInput,
  type PullRequestInput,
  ShipTextGenerationError,
  ShipTextGenerator,
} from "../textGeneration/ShipTextGenerator.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import * as ThreadServiceModule from "../thread/ThreadService.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { GitService, type GitServiceOptions, layer } from "./GitService.ts";
import { parseGitHubRemote } from "./pullRequests.ts";
import { parsePorcelainV2 } from "./status.ts";

const SECRET = "ghp_SECRETtoken1234567890";
const BASIC = Buffer.from(`x-access-token:${SECRET}`).toString("base64");
const REMOTE_URL = "https://github.com/acme/app.git";
const API = "https://api.github.com";
const PULLS = `${API}/repos/acme/app/pulls`;
const openPrUrl = (branch: string) => `${PULLS}?state=open&per_page=1&head=${encodeURIComponent(`acme:${branch}`)}`;

let base: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-git-test-")));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
}, 60_000);

const testEnv = gitEnv(process.env, {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GH_TOKEN: "",
  GITHUB_TOKEN: "",
});

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
    cwd,
    env: testEnv,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};
const gitStatus = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, env: testEnv, encoding: "utf8" }).status;

let counter = 0;
const freshDir = (name: string) => {
  const dir = join(base, `${++counter}`, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const commitFile = (dir: string, file: string, content: string, message: string) => {
  writeFileSync(join(dir, file), content);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", message);
};

/** A bare remote with `main`, and a clone whose origin is a GitHub URL rewritten to the bare repo. */
const makeProject = () => {
  const remote = freshDir("origin.git");
  git(remote, "init", "-q", "--bare", "-b", "main");
  const seed = freshDir("seed");
  git(seed, "init", "-q", "-b", "main");
  commitFile(seed, "README.md", "# app\n", "init");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "-q", "origin", "main");
  const project = join(freshDir("clones"), "app");
  git(base, "clone", "-q", remote, project);
  git(project, "config", "commit.gpgsign", "false");
  git(project, "config", `url.${remote.replaceAll("\\", "/")}.insteadOf`, REMOTE_URL);
  git(project, "remote", "set-url", "origin", REMOTE_URL);
  return { remote, project };
};

/** The fake generator: every test sets what it does. Never a real model. */
let commitText: (
  input: CommitMessageInput,
) => Effect.Effect<{ subject: string; body: string }, ShipTextGenerationError>;
let prText: (input: PullRequestInput) => Effect.Effect<{ title: string; body: string }, ShipTextGenerationError>;
const commitCalls: Array<CommitMessageInput> = [];
const prCalls: Array<PullRequestInput> = [];

beforeEach(() => {
  commitText = () => Effect.succeed({ subject: "feat(app): adiciona saudação.", body: "- cria hello.txt" });
  prText = () => Effect.succeed({ title: "feat(app): saudação", body: "## O que mudou\n- hello" });
  commitCalls.length = 0;
  prCalls.length = 0;
});

const fakeTexts = Layer.succeed(
  ShipTextGenerator,
  ShipTextGenerator.of({
    commitMessage: (input) =>
      Effect.suspend(() => {
        commitCalls.push(input);
        return commitText(input);
      }),
    pullRequest: (input) =>
      Effect.suspend(() => {
        prCalls.push(input);
        return prText(input);
      }),
  }),
);

const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Saudação") }));

type Services = GitService | ThreadService | ProjectService | EventStore | SqlClient.SqlClient;

interface Setup {
  readonly routes?: Record<string, FakeAnswer | ReadonlyArray<FakeAnswer>>;
  readonly token?: string | null;
  readonly options?: GitServiceOptions;
}

const run = <A, E>(effect: Effect.Effect<A, E, Services>, setup: Setup = {}) => {
  const api = fakeFetch(setup.routes ?? {});
  const token = setup.token === undefined ? SECRET : setup.token;
  const services = layer({
    env: testEnv,
    client: makeGitHubClient({ fetch: api.fetch, retries: 0 }),
    token: { env: token === null ? {} : { GH_TOKEN: token }, ghToken: async () => null },
    ...setup.options,
  }).pipe(
    Layer.provide(fakeTexts),
    Layer.provideMerge(
      ThreadServiceModule.layer({ env: testEnv, worktreesDir: freshDir("worktrees"), titleTimeoutMs: 2000 }),
    ),
    Layer.provide(fakeTitles),
    Layer.provideMerge(ProjectServiceModule.layer({ env: testEnv })),
    Layer.provideMerge(layerServices),
    Layer.provideMerge(Sqlite.layerMemory),
  );
  return runCapturingLogs(effect.pipe(Effect.provide(services))).then((result) => ({ ...result, calls: api.calls }));
};

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return { _tag: "success" } as Record<string, unknown>;
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  return reason && reason._tag === "Fail"
    ? (reason.error as Record<string, unknown>)
    : ({ _tag: "defect", cause: String(exit.cause) } as Record<string, unknown>);
};

const successOf = <A>(exit: Exit.Exit<A, unknown>): A => {
  if (Exit.isFailure(exit)) throw new Error(`unexpected failure: ${String(exit.cause)}`);
  return exit.value;
};

const newThread = (dir: string, input: { issueNumber?: number; issueTitle?: string } = {}) =>
  Effect.gen(function* () {
    const project = yield* (yield* ProjectService).addFolder(dir);
    return yield* (yield* ThreadService).create({ projectId: project.id, text: "Adiciona saudação", ...input });
  });

const worktree = (thread: Thread) => {
  if (thread.workspace.kind !== "worktree") throw new Error("expected a worktree");
  return thread.workspace;
};

/** Every persisted git config of the project (shared and per-worktree) has no trace of the token. */
const expectNoTokenInConfig = (project: string) => {
  const config = readFileSync(join(project, ".git", "config"), "utf8");
  expect(config).not.toContain(SECRET);
  expect(config).not.toContain(BASIC);
  expect(config.toLowerCase()).not.toContain("extraheader");
};

const expectNoToken = (text: string) => {
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain(BASIC);
};

const prBody = (number: number, branch: string) => ({
  number,
  html_url: `https://github.com/acme/app/pull/${number}`,
  state: "open",
  draft: false,
  head: { ref: branch },
});

const created = (number: number, branch: string): FakeAnswer => ({ status: 201, body: prBody(number, branch) });

describe("git.shipIt", () => {
  test("commits, pushes dsr/<slug> with the token only in the environment, creates the PR and records it", async () => {
    const { remote, project } = makeProject();
    // A pre-push hook that only says whether the auth header config reached the push (never its value).
    const hooks = join(project, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    const marker = join(base, `${++counter}-push-env.txt`);
    writeFileSync(
      join(hooks, "pre-push"),
      `#!/bin/sh\necho "$GIT_CONFIG_KEY_0" > "${marker.replaceAll("\\", "/")}"\nexit 0\n`,
    );
    chmodSync(join(hooks, "pre-push"), 0o755);

    const branch = "dsr/52-saudacao";
    const { exit, lines, calls } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project, { issueNumber: 52, issueTitle: "Saudação" });
        const wt = worktree(thread);
        writeFileSync(join(wt.path, "hello.txt"), "olá\n");
        writeFileSync(join(wt.path, "README.md"), "# app\n\nmais\n");
        const result = yield* (yield* GitService).shipIt({
          threadId: thread.id,
          commitMessage: "feat(app): adiciona saudação\n\n- cria hello.txt",
          prTitle: "feat(app): saudação",
          prBody: "## O que mudou\n- hello\n\nCloses #52",
          draft: true,
        });
        const after = yield* (yield* ThreadService).get(thread.id);
        const events = yield* (yield* EventStore).readFrom(0);
        return { thread, wt, result, after: after.thread, events };
      }),
      { routes: { [openPrUrl(branch)]: { status: 200, body: [] }, [PULLS]: created(7, branch) } },
    );
    const { wt, result, after, events } = successOf(exit);
    expect(wt.branch).toBe(branch);

    expect(result).toMatchObject({
      committed: true,
      prNumber: 7,
      prUrl: "https://github.com/acme/app/pull/7",
      prCreated: true,
    });
    // The commit is on the remote branch, with the confirmed message.
    expect(git(remote, "rev-parse", `refs/heads/${branch}`)).toBe(result.sha);
    expect(git(remote, "log", "-1", "--format=%B", branch)).toBe("feat(app): adiciona saudação\n\n- cria hello.txt");
    expect(git(remote, "show", `${branch}:hello.txt`)).toBe("olá");
    // Upstream set by `push -u`; worktree clean.
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe(`origin/${branch}`);
    expect(git(wt.path, "status", "--porcelain")).toBe("");
    // The header config reached the push process, and nothing persisted it.
    expect(readFileSync(marker, "utf8").trim()).toBe("http.https://github.com/.extraHeader");
    expectNoTokenInConfig(project);

    // The PR request: base = default branch, head = the thread branch, draft.
    const post = calls.find((call) => call.method === "POST");
    expect(post?.url).toBe(PULLS);
    expect(JSON.parse(post?.body ?? "{}")).toEqual({
      title: "feat(app): saudação",
      body: "## O que mudou\n- hello\n\nCloses #52",
      head: branch,
      base: "main",
      draft: true,
    });
    expect(post?.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    // Edited texts: the generator was not called.
    expect(commitCalls).toHaveLength(0);
    expect(prCalls).toHaveLength(0);

    expect(after.pr).toEqual({ number: 7, url: "https://github.com/acme/app/pull/7", state: "open", checks: "none" });
    const last = events.at(-1);
    expect(last?.type).toBe("thread.updated");
    expect((last?.payload as { thread: Thread } | undefined)?.thread.pr?.number).toBe(7);
    expectNoToken(lines.join("\n"));
  }, 90_000);

  test("generates the messages when none are given, with Closes #N, and updates an open PR instead of creating one", async () => {
    const { project } = makeProject();
    const branch = "dsr/52-saudacao";
    const { exit, calls } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project, { issueNumber: 52, issueTitle: "Saudação" });
        writeFileSync(join(worktree(thread).path, "hello.txt"), "olá\n");
        const service = yield* GitService;
        const first = yield* service.shipIt({ threadId: thread.id });
        writeFileSync(join(worktree(thread).path, "hello.txt"), "olá de novo\n");
        const second = yield* service.shipIt({ threadId: thread.id, commitMessage: "fix(app): ajusta saudação" });
        return { thread, first, second };
      }),
      {
        routes: {
          [openPrUrl(branch)]: [
            { status: 200, body: [] },
            { status: 200, body: [prBody(9, branch)] },
          ],
          [PULLS]: created(9, branch),
        },
      },
    );
    const { thread, first, second } = successOf(exit);
    expect(worktree(thread).branch).toBe(branch);
    expect(first).toMatchObject({ committed: true, prNumber: 9, prCreated: true });
    expect(second).toMatchObject({ committed: true, prNumber: 9, prCreated: false });

    // Generated commit (cleaned: no trailing period) and PR body with Closes #52.
    expect(git(worktree(thread).path, "log", "-1", "--skip=1", "--format=%B")).toBe(
      "feat(app): adiciona saudação\n\n- cria hello.txt",
    );
    expect(commitCalls[0]?.issue).toEqual({ number: 52, title: "Saudação" });
    expect(commitCalls[0]?.patch).toContain("+olá");
    const post = JSON.parse(calls.find((call) => call.method === "POST")?.body ?? "{}");
    expect(post.title).toBe("feat(app): saudação");
    expect(post.body).toBe("## O que mudou\n- hello\n\nCloses #52");
    expect(post.draft).toBe(false);
    // The second ship found the open PR: no new POST, and no PATCH without edited PR texts.
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(0);
  }, 90_000);

  test("updates the open PR with the edited title and body", async () => {
    const { project } = makeProject();
    const branch = "dsr/saudacao";
    const { exit, calls } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project);
        writeFileSync(join(worktree(thread).path, "hello.txt"), "olá\n");
        return yield* (yield* GitService).shipIt({ threadId: thread.id, prTitle: "novo título", prBody: "novo corpo" });
      }),
      {
        routes: {
          [openPrUrl(branch)]: { status: 200, body: [prBody(3, branch)] },
          [`${PULLS}/3`]: { status: 200, body: prBody(3, branch) },
        },
      },
    );
    expect(successOf(exit)).toMatchObject({ prNumber: 3, prCreated: false });
    const patch = calls.find((call) => call.method === "PATCH");
    expect(JSON.parse(patch?.body ?? "{}")).toEqual({ title: "novo título", body: "novo corpo" });
  }, 90_000);

  test("falls back to plain texts when the generator fails", async () => {
    const { project } = makeProject();
    commitText = () => Effect.fail(new ShipTextGenerationError({ reason: "not-installed", message: "no claude" }));
    prText = () => Effect.fail(new ShipTextGenerationError({ reason: "failed", message: "boom" }));
    const branch = "dsr/saudacao";
    const { exit } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project);
        writeFileSync(join(worktree(thread).path, "hello.txt"), "olá\n");
        const preview = yield* (yield* GitService).prepareShip(thread.id);
        return preview;
      }),
      { routes: { [openPrUrl(branch)]: { status: 200, body: [] } } },
    );
    const preview = successOf(exit);
    expect(preview).toMatchObject({
      branch,
      baseBranch: "main",
      hasChanges: true,
      commitMessage: "chore: atualiza hello.txt",
      prTitle: "chore: atualiza hello.txt",
      generated: false,
    });
    expect(preview.prBody).toContain("## Como testar");
  }, 90_000);

  test("without changes: NoChanges, and nothing reaches GitHub", async () => {
    const { project } = makeProject();
    const { exit, calls } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project);
        return yield* (yield* GitService).shipIt({ threadId: thread.id });
      }),
    );
    expect(failureOf(exit)._tag).toBe("NoChanges");
    expect(calls).toHaveLength(0);
  }, 90_000);

  test("without a GitHub token: GitHubAuthMissing before any commit", async () => {
    const { project } = makeProject();
    const { exit } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project);
        writeFileSync(join(worktree(thread).path, "hello.txt"), "olá\n");
        const result = yield* Effect.exit((yield* GitService).shipIt({ threadId: thread.id }));
        return { thread, result };
      }),
      { token: null },
    );
    const { thread, result } = successOf(exit);
    expect(failureOf(result)._tag).toBe("GitHubAuthMissing");
    // Nothing was committed: the change is still there, untracked.
    expect(git(worktree(thread).path, "status", "--porcelain")).toBe("?? hello.txt");
    expect(git(worktree(thread).path, "rev-list", "--count", "origin/main..HEAD")).toBe("0");
  }, 90_000);

  test("without origin: NoRemote", async () => {
    const project = freshDir("local");
    git(project, "init", "-q", "-b", "main");
    commitFile(project, "README.md", "# local\n", "init");
    const { exit } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project);
        writeFileSync(join(worktree(thread).path, "hello.txt"), "olá\n");
        return yield* (yield* GitService).shipIt({ threadId: thread.id });
      }),
    );
    expect(failureOf(exit)._tag).toBe("NoRemote");
  }, 90_000);

  test("a non-fast-forward push becomes PushNonFastForward, with no token in the message", async () => {
    const { remote, project } = makeProject();
    const branch = "dsr/saudacao";
    // Someone else pushed to the same branch first.
    const other = join(freshDir("other"), "app");
    git(base, "clone", "-q", remote, other);
    git(other, "checkout", "-q", "-b", branch);
    commitFile(other, "other.txt", "outro\n", "outro commit");
    git(other, "push", "-q", "origin", branch);

    const { exit, lines } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project);
        writeFileSync(join(worktree(thread).path, "hello.txt"), "olá\n");
        return yield* (yield* GitService).shipIt({ threadId: thread.id, commitMessage: "feat: oi" });
      }),
    );
    const error = failureOf(exit);
    expect(error._tag).toBe("PushNonFastForward");
    expect(String(error.stderr)).toContain("rejected");
    expectNoToken(JSON.stringify(error));
    expectNoToken(lines.join("\n"));
    expectNoTokenInConfig(project);
  }, 90_000);

  test("a failing pre-commit hook becomes HookFailed with its output", async () => {
    const { project } = makeProject();
    const hooks = join(project, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho 'lint falhou: hello.txt' >&2\nexit 1\n");
    chmodSync(join(hooks, "pre-commit"), 0o755);
    const { exit } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project);
        writeFileSync(join(worktree(thread).path, "hello.txt"), "olá\n");
        return yield* (yield* GitService).shipIt({ threadId: thread.id, commitMessage: "feat: oi" });
      }),
    );
    const error = failureOf(exit);
    expect(error._tag).toBe("HookFailed");
    expect(error.hook).toBe("pre-commit");
    expect(String(error.output)).toContain("lint falhou: hello.txt");
  }, 90_000);

  test("unmerged files become MergeConflict", async () => {
    const { project } = makeProject();
    const { exit } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project);
        const path = worktree(thread).path;
        git(path, "checkout", "-q", "-b", "side");
        commitFile(path, "README.md", "# lado\n", "side");
        git(path, "checkout", "-q", worktree(thread).branch);
        commitFile(path, "README.md", "# thread\n", "thread");
        expect(gitStatus(path, "merge", "side")).not.toBe(0);
        return yield* (yield* GitService).shipIt({ threadId: thread.id });
      }),
    );
    const error = failureOf(exit);
    expect(error._tag).toBe("MergeConflict");
    expect(error.files).toEqual(["README.md"]);
  }, 90_000);

  test("a rate-limited GitHub becomes GitHubRateLimited", async () => {
    const { project } = makeProject();
    const branch = "dsr/saudacao";
    const { exit } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project);
        writeFileSync(join(worktree(thread).path, "hello.txt"), "olá\n");
        return yield* (yield* GitService).shipIt({ threadId: thread.id, commitMessage: "feat: oi" });
      }),
      {
        routes: {
          [openPrUrl(branch)]: {
            status: 403,
            body: { message: "API rate limit exceeded" },
            headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" },
          },
        },
      },
    );
    expect(failureOf(exit)).toMatchObject({ _tag: "GitHubRateLimited", resetAt: "2030-01-01T00:00:00.000Z" });
  }, 90_000);
});

describe("git.prepareShip and git.status", () => {
  test("suggests the texts without touching the index, and status sees the changes", async () => {
    const { project } = makeProject();
    const { exit } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project, { issueNumber: 8, issueTitle: "Saudação" });
        const path = worktree(thread).path;
        writeFileSync(join(path, "hello.txt"), "olá\n");
        writeFileSync(join(path, "README.md"), "# app\nmudou\n");
        const service = yield* GitService;
        const before = yield* service.status(thread.id);
        prText = () => Effect.succeed({ title: "feat: saudação", body: "## O que mudou\n- hello" });
        const preview = yield* service.prepareShip(thread.id);
        return { path, before, preview };
      }),
    );
    const { path, before, preview } = successOf(exit);
    expect(before).toMatchObject({
      branch: "dsr/8-saudacao",
      ahead: 0,
      behind: 0,
      dirty: true,
      hasUpstream: false,
      hasRemote: true,
    });
    expect([...before.files].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
      { path: "README.md", status: "modified" },
      { path: "hello.txt", status: "untracked" },
    ]);
    expect(preview).toMatchObject({
      branch: "dsr/8-saudacao",
      baseBranch: "main",
      hasChanges: true,
      commitMessage: "feat(app): adiciona saudação\n\n- cria hello.txt",
      prTitle: "feat: saudação",
      generated: true,
    });
    // Closes #8 added to the generated body.
    expect(preview.prBody).toBe("## O que mudou\n- hello\n\nCloses #8");
    // The untracked file is in the diff given to the generator, and the real index was not touched.
    expect(commitCalls[0]?.patch).toContain("hello.txt");
    expect(prCalls[0]?.commits).toContain("feat(app): adiciona saudação");
    expect(git(path, "diff", "--cached", "--name-only")).toBe("");
    expect(git(path, "ls-files", "--others", "--exclude-standard")).toBe("hello.txt");
  }, 90_000);

  test("NoChanges when there is nothing to commit nor to push", async () => {
    const { project } = makeProject();
    const { exit } = await run(
      Effect.gen(function* () {
        const thread = yield* newThread(project);
        return yield* (yield* GitService).prepareShip(thread.id);
      }),
    );
    expect(failureOf(exit)._tag).toBe("NoChanges");
  }, 90_000);
});

describe("helpers", () => {
  test("parsePorcelainV2 reads branch, upstream, ahead/behind and every kind of file", () => {
    const output = [
      "# branch.oid 0123",
      "# branch.head dsr/x",
      "# branch.upstream origin/dsr/x",
      "# branch.ab +2 -1",
      "1 .M N... 100644 100644 100644 aaa bbb src/a b.ts",
      "1 A. N... 000000 100644 100644 000 ccc new.ts",
      "1 .D N... 100644 100644 000000 ddd ddd gone.ts",
      "2 R. N... 100644 100644 100644 eee eee R100 to.ts",
      "from.ts",
      "u UU N... 100644 100644 100644 100644 f1 f2 f3 both.ts",
      "? untracked.txt",
      "",
    ].join("\0");
    expect(parsePorcelainV2(output)).toEqual({
      branch: "dsr/x",
      upstream: "origin/dsr/x",
      ahead: 2,
      behind: 1,
      files: [
        { path: "src/a b.ts", status: "modified" },
        { path: "new.ts", status: "added" },
        { path: "gone.ts", status: "deleted" },
        { path: "to.ts", status: "renamed", from: "from.ts" },
        { path: "both.ts", status: "conflicted" },
        { path: "untracked.txt", status: "untracked" },
      ],
    });
  });

  test("parseGitHubRemote accepts https and SSH GitHub URLs only", () => {
    expect(parseGitHubRemote("https://github.com/acme/app.git")).toEqual({ owner: "acme", repo: "app" });
    expect(parseGitHubRemote("https://x-access-token:abc@github.com/acme/app")).toEqual({ owner: "acme", repo: "app" });
    expect(parseGitHubRemote("git@github.com:acme/app.git")).toEqual({ owner: "acme", repo: "app" });
    expect(parseGitHubRemote("ssh://git@github.com/acme/app.git")).toEqual({ owner: "acme", repo: "app" });
    expect(parseGitHubRemote("https://gitlab.com/acme/app.git")).toBeNull();
    expect(parseGitHubRemote("C:/repos/app.git")).toBeNull();
  });
});
