import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Thread } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";

import { EventStore } from "../persistence/EventStore.ts";
import { layerServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { gitEnv } from "../project/git.ts";
import * as ProjectServiceModule from "../project/ProjectService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { TitleGenerationError, TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import { issueUrl, layer, messageText, ThreadService, type ThreadServiceOptions } from "./ThreadService.ts";

let base: string;

beforeAll(() => {
  // realpath: on Windows the temp dir may be an 8.3 short path (RUNNER~1).
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-threads-test-")));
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

/** A repository with one commit on `branch`. */
const makeRepo = (name: string, branch = "main") => {
  const dir = freshDir(name);
  git(dir, "init", "-q", "-b", branch);
  commitFile(dir, "README.md", "# test\n", "init");
  return dir;
};

/**
 * A bare "remote" with one commit on `branch`, a clone of it (the project) and the seed repository
 * that pushes to the remote.
 */
const makeRemoteSetup = (branch = "main") => {
  const remote = freshDir("origin.git");
  git(remote, "init", "-q", "--bare", "-b", branch);
  const seed = makeRepo("seed", branch);
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "-q", "origin", branch);
  const project = join(freshDir("clones"), "app");
  git(base, "clone", "-q", remote, project);
  return { remote, seed, project };
};

/** The fake title generator: every test sets what it does. Never a real model. */
let generateTitle: (text: string) => Effect.Effect<string, TitleGenerationError> = () => Effect.succeed("Título");
const titleCalls: Array<string> = [];

beforeEach(() => {
  generateTitle = () => Effect.succeed("Título");
  titleCalls.length = 0;
});

const fakeTitles = Layer.succeed(
  TitleGenerator,
  TitleGenerator.of({
    generate: ({ text }) =>
      Effect.suspend(() => {
        titleCalls.push(text);
        return generateTitle(text);
      }),
  }),
);

type Services = ThreadService | ProjectService | EventStore | SqlClient.SqlClient;

const run = <A, E>(effect: Effect.Effect<A, E, Services>, options: ThreadServiceOptions = {}) =>
  Effect.runPromiseExit(
    effect.pipe(
      Effect.provide(
        layer({ env: testEnv, worktreesDir: join(base, "worktrees"), titleTimeoutMs: 2000, ...options }).pipe(
          Layer.provide(fakeTitles),
          Layer.provideMerge(ProjectServiceModule.layer({ env: testEnv })),
          Layer.provideMerge(layerServices),
          Layer.provideMerge(Sqlite.layerMemory),
        ),
      ),
      Effect.provideService(References.MinimumLogLevel, "Error"),
    ),
  );

const ok = async <A, E>(effect: Effect.Effect<A, E, Services>, options?: ThreadServiceOptions) => {
  const exit = await run(effect, options);
  if (Exit.isFailure(exit)) throw new Error(`unexpected failure: ${String(exit.cause)}`);
  return exit.value;
};

const failure = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return { _tag: "success" };
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  return reason && reason._tag === "Fail" ? (reason.error as { _tag: string; stderr?: string }) : { _tag: "defect" };
};

/** Adds `dir` as a project and creates a thread in it. */
const createIn = (dir: string, input: { text?: string; mode?: "worktree" | "folder" } = {}) =>
  Effect.gen(function* () {
    const project = yield* (yield* ProjectService).addFolder(dir);
    const thread = yield* (yield* ThreadService).create({ projectId: project.id, text: "Conserta o login", ...input });
    return { project, thread };
  });

const worktreeOf = (thread: Thread) => {
  if (thread.workspace.kind !== "worktree") throw new Error(`expected a worktree, got ${thread.workspace.kind}`);
  return thread.workspace;
};

describe("thread.create with a remote", () => {
  test("fetches origin and creates dsr/<slug> in <worktrees>/<repo>/<slug> from the updated origin/main", async () => {
    const { seed, project } = makeRemoteSetup();
    const cloned = git(project, "rev-parse", "HEAD");
    // A new commit on the remote after the clone: only a fetch brings it.
    commitFile(seed, "new.txt", "after the clone\n", "after clone");
    git(seed, "push", "-q", "origin", "main");
    const remoteHead = git(seed, "rev-parse", "HEAD");
    expect(remoteHead).not.toBe(cloned);

    generateTitle = () => Effect.succeed("Corrigir login com OAuth");
    const worktrees = join(base, "wt-remote");
    const result = await ok(
      Effect.gen(function* () {
        const created = yield* createIn(project);
        const events = yield* (yield* EventStore).readFrom(0);
        return { ...created, events };
      }),
      { worktreesDir: worktrees },
    );

    const { thread } = result;
    expect(thread).toMatchObject({
      projectId: result.project.id,
      title: "Corrigir login com OAuth",
      slug: "corrigir-login-com-oauth",
      status: "idle",
      provider: "claude",
      model: "default",
      permissionMode: "auto",
    });
    const workspace = worktreeOf(thread);
    expect(workspace).toEqual({
      kind: "worktree",
      path: join(worktrees, "app", "corrigir-login-com-oauth"),
      branch: "dsr/corrigir-login-com-oauth",
      baseRef: "origin/main",
    });
    expect(git(workspace.path, "rev-parse", "HEAD")).toBe(remoteHead);
    expect(readFileSync(join(workspace.path, "new.txt"), "utf8")).toBe("after the clone\n");
    expect(git(workspace.path, "symbolic-ref", "--short", "HEAD")).toBe("dsr/corrigir-login-com-oauth");
    // The branch does not track origin/main, and the project checkout was not touched.
    expect(spawnSync("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], { cwd: workspace.path }).status).not.toBe(0);
    expect(git(project, "rev-parse", "HEAD")).toBe(cloned);

    expect(titleCalls).toEqual(["Conserta o login"]);
    expect(result.events.map((event) => event.type)).toEqual(["project.added", "thread.created", "project.updated"]);
    expect(result.events[1]?.payload).toEqual({ thread });
  }, 60_000);

  test("without origin/HEAD, falls back to origin/master", async () => {
    const { project } = makeRemoteSetup("master");
    git(project, "remote", "set-head", "origin", "-d");
    const { thread } = await ok(createIn(project));
    expect(worktreeOf(thread).baseRef).toBe("origin/master");
  }, 60_000);

  test("a failed fetch starts from the branch fetched before; without one it is a GitError", async () => {
    const { project } = makeRemoteSetup();
    git(project, "remote", "set-url", "origin", join(base, "missing-remote.git"));
    const { thread } = await ok(createIn(project));
    expect(worktreeOf(thread).baseRef).toBe("origin/main");

    const never = makeRepo("never-fetched");
    git(never, "remote", "add", "origin", join(base, "missing-remote.git"));
    const exit = await run(createIn(never));
    const error = failure(exit);
    expect(error._tag).toBe("GitError");
    expect(error.stderr?.length ?? 0).toBeGreaterThan(0);
  }, 60_000);
});

describe("thread.create without a remote, without git, and in the folder", () => {
  test("git without a remote: from the local main", async () => {
    const dir = makeRepo("local");
    const head = git(dir, "rev-parse", "HEAD");
    const { thread } = await ok(createIn(dir));
    const workspace = worktreeOf(thread);
    expect(workspace.baseRef).toBe("main");
    expect(git(workspace.path, "rev-parse", "HEAD")).toBe(head);
  }, 60_000);

  test("git without main or master: from the checked-out branch", async () => {
    const dir = makeRepo("trunk-only", "trunk");
    const { thread } = await ok(createIn(dir));
    expect(worktreeOf(thread).baseRef).toBe("trunk");
  }, 60_000);

  test("without git: works in the project folder", async () => {
    const dir = freshDir("plain");
    const { thread } = await ok(createIn(dir));
    expect(thread.workspace).toEqual({ kind: "folder", path: dir });
    expect(thread.slug).toBe("titulo");
  });

  test("a repository without commits: works in the folder", async () => {
    const dir = freshDir("empty-repo");
    git(dir, "init", "-q", "-b", "main");
    const { thread } = await ok(createIn(dir));
    expect(thread.workspace).toEqual({ kind: "folder", path: dir });
  });

  test('mode folder ("Trabalhar na pasta atual"): no worktree and no branch', async () => {
    const dir = makeRepo("current-folder");
    const { thread } = await ok(createIn(dir, { mode: "folder" }));
    expect(thread.workspace).toEqual({ kind: "folder", path: dir });
    expect(git(dir, "branch", "--list", "dsr/*")).toBe("");
  });
});

describe("slugs", () => {
  test("the same title in the same project gets -2, -3; existing branches and folders also count", async () => {
    const dir = makeRepo("collide");
    git(dir, "branch", "dsr/titulo-3");
    const worktrees = join(base, "wt-collide");
    mkdirSync(join(worktrees, "collide", "titulo-4"), { recursive: true });
    const slugs = await ok(
      Effect.gen(function* () {
        const project = yield* (yield* ProjectService).addFolder(dir);
        const threads = yield* ThreadService;
        const created = yield* Effect.forEach([1, 2, 3, 4], () =>
          threads.create({ projectId: project.id, text: "qualquer coisa" }),
        );
        return created.map((thread) => thread.slug);
      }),
      { worktreesDir: worktrees },
    );
    expect(slugs).toEqual(["titulo", "titulo-2", "titulo-5", "titulo-6"]);
    expect(existsSync(join(worktrees, "collide", "titulo-6"))).toBe(true);
  }, 60_000);

  test("concurrent creations never pick the same slug", async () => {
    const dir = freshDir("concurrent");
    const slugs = await ok(
      Effect.gen(function* () {
        const project = yield* (yield* ProjectService).addFolder(dir);
        const threads = yield* ThreadService;
        const created = yield* Effect.forEach(
          [1, 2, 3, 4, 5],
          () => threads.create({ projectId: project.id, text: "mesma coisa" }),
          { concurrency: "unbounded" },
        );
        return created.map((thread) => thread.slug).sort();
      }),
    );
    expect(slugs).toEqual(["titulo", "titulo-2", "titulo-3", "titulo-4", "titulo-5"]);
  });

  test("an issue gives <number>-<title> and a link to the issue on GitHub", async () => {
    const dir = makeRepo("issue-repo");
    git(dir, "remote", "add", "origin", "https://github.com/petzada/disruptive.git");
    const thread = await ok(
      Effect.gen(function* () {
        const project = yield* (yield* ProjectService).addFolder(dir);
        return yield* (yield* ThreadService).create({
          projectId: project.id,
          text: "Resolve a issue",
          mode: "folder",
          issueNumber: 29,
          issueTitle: "Criar thread: fetch, worktree, título e slug",
        });
      }),
    );
    expect(thread.slug).toBe("29-criar-thread-fetch-worktree-titulo-e");
    expect(thread.issue).toEqual({
      number: 29,
      url: "https://github.com/petzada/disruptive/issues/29",
      title: "Criar thread: fetch, worktree, título e slug",
    });
  });
});

describe("titles", () => {
  test("a failed generation keeps the provisional title (first 40 characters)", async () => {
    generateTitle = () => Effect.fail(new TitleGenerationError({ reason: "not-installed", message: "no claude" }));
    const text = "Quero que a thread nova crie uma worktree a partir do origin/main";
    const { thread } = await ok(createIn(freshDir("fail"), { text }));
    expect(thread.title).toBe("Quero que a thread nova crie uma worktre");
    expect(thread.slug).toBe("quero-que-a-thread-nova-crie-uma-worktre");
  });

  test("a late title replaces the provisional one, but not the slug", async () => {
    generateTitle = () => Effect.succeed("Worktree por thread").pipe(Effect.delay("300 millis"));
    const result = await ok(
      Effect.gen(function* () {
        const { thread } = yield* createIn(freshDir("late"), { text: "crie a worktree" });
        const threads = yield* ThreadService;
        yield* Effect.sleep("700 millis");
        const later = (yield* threads.get(thread.id)).thread;
        const events = yield* (yield* EventStore).readFrom(0);
        return { thread, later, events };
      }),
      { titleTimeoutMs: 50 },
    );
    expect(result.thread.title).toBe("crie a worktree");
    expect(result.thread.slug).toBe("crie-a-worktree");
    expect(result.later.title).toBe("Worktree por thread");
    expect(result.later.slug).toBe("crie-a-worktree");
    expect(result.events.map((event) => event.type)).toContain("thread.updated");
  });

  test("a late title never overwrites a rename", async () => {
    generateTitle = () => Effect.succeed("Worktree por thread").pipe(Effect.delay("300 millis"));
    const later = await ok(
      Effect.gen(function* () {
        const { thread } = yield* createIn(freshDir("renamed"), { text: "crie a worktree" });
        const threads = yield* ThreadService;
        yield* threads.rename({ id: thread.id, title: "Meu nome" });
        yield* Effect.sleep("700 millis");
        return (yield* threads.get(thread.id)).thread;
      }),
      { titleTimeoutMs: 50 },
    );
    expect(later.title).toBe("Meu nome");
  });

  test("no text (only attachments): no generation, a fixed title", async () => {
    const thread = await ok(
      Effect.gen(function* () {
        const project = yield* (yield* ProjectService).addFolder(freshDir("no-text"));
        return yield* (yield* ThreadService).create({
          projectId: project.id,
          parts: [{ type: "image", attachmentId: "a1", mime: "image/png" }],
        });
      }),
    );
    expect(titleCalls).toEqual([]);
    expect(thread.title).toBe("Nova thread");
    expect(thread.slug).toBe("nova-thread");
  });
});

describe("thread.list, get, rename, setPermissionMode, setModel", () => {
  test("list by recency, archived hidden; updates bump updatedAt and record thread.updated", async () => {
    const result = await ok(
      Effect.gen(function* () {
        const projects = yield* ProjectService;
        const project = yield* projects.addFolder(freshDir("crud"));
        yield* projects.update({ id: project.id, permissionModeDefault: "bypass" });
        const threads = yield* ThreadService;
        const first = yield* threads.create({ projectId: project.id, text: "primeira" });
        yield* Effect.sleep("5 millis");
        const second = yield* threads.create({ projectId: project.id, text: "segunda" });
        yield* Effect.sleep("5 millis");
        const renamed = yield* threads.rename({ id: first.id, title: "  Novo   título " });
        const unchanged = yield* threads.rename({ id: first.id, title: "   " });
        const mode = yield* threads.setPermissionMode({ id: first.id, mode: "auto" });
        const model = yield* threads.setModel({ id: first.id, model: "claude-opus-5-5", effort: "high" });
        const cleared = yield* threads.setModel({ id: first.id, model: "claude-sonnet-5-5" });
        const listed = yield* threads.list({ projectId: project.id });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE threads SET status = 'archived' WHERE id = ${second.id}`;
        const active = yield* threads.list({ projectId: project.id });
        const all = yield* threads.list({ projectId: project.id, includeArchived: true });
        const detail = yield* threads.get(first.id);
        const events = yield* (yield* EventStore).readFrom(0);
        return { first, second, renamed, unchanged, mode, model, cleared, listed, active, all, detail, events };
      }),
    );
    expect(result.first.permissionMode).toBe("bypass");
    expect(result.renamed.title).toBe("Novo título");
    expect(result.renamed.slug).toBe(result.first.slug);
    expect(result.renamed.updatedAt > result.first.updatedAt).toBe(true);
    expect(result.unchanged).toEqual(result.renamed);
    expect(result.mode.permissionMode).toBe("auto");
    expect(result.model).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
    expect(result.cleared.model).toBe("claude-sonnet-5-5");
    expect(result.cleared.effort).toBeUndefined();
    expect(result.listed.map((thread) => thread.id)).toEqual([result.first.id, result.second.id]);
    expect(result.active.map((thread) => thread.id)).toEqual([result.first.id]);
    expect(result.all).toHaveLength(2);
    expect(result.detail).toEqual({ thread: result.cleared, messages: [], queue: [], approvals: [] });
    expect(result.events.filter((event) => event.type === "thread.updated")).toHaveLength(4);
  });

  test("unknown ids are NotFound", async () => {
    const calls = [
      (threads: ThreadService["Service"]) => threads.create({ projectId: "nope", text: "x" }),
      (threads: ThreadService["Service"]) => threads.get("nope"),
      (threads: ThreadService["Service"]) => threads.rename({ id: "nope", title: "x" }),
      (threads: ThreadService["Service"]) => threads.setPermissionMode({ id: "nope", mode: "auto" }),
      (threads: ThreadService["Service"]) => threads.setModel({ id: "nope", model: "x" }),
    ];
    for (const call of calls) {
      const exit = await run(
        Effect.gen(function* () {
          return yield* call(yield* ThreadService);
        }),
      );
      expect(failure(exit)._tag).toBe("NotFound");
    }
    const none = await ok(
      Effect.gen(function* () {
        return yield* (yield* ThreadService).list({ projectId: "nope" });
      }),
    );
    expect(none).toEqual([]);
  });
});

describe("helpers", () => {
  test("issueUrl only for GitHub remotes", () => {
    expect(issueUrl("https://github.com/petzada/disruptive.git", 7)).toBe(
      "https://github.com/petzada/disruptive/issues/7",
    );
    expect(issueUrl("git@github.com:petzada/disruptive.git", 7)).toBe("https://github.com/petzada/disruptive/issues/7");
    expect(issueUrl("https://gitlab.com/a/b.git", 7)).toBeUndefined();
    expect(issueUrl(null, 7)).toBeUndefined();
  });

  test("messageText prefers text, else joins the text parts", () => {
    expect(messageText({ text: "oi" })).toBe("oi");
    expect(
      messageText({
        parts: [
          { type: "text", text: "a" },
          { type: "image", attachmentId: "x", mime: "image/png" },
          { type: "text", text: "b" },
        ],
      }),
    ).toBe("a\nb");
  });
});
