/**
 * Thread life cycle (1.2.3) over real git repositories (a bare "remote" in a temp folder, never the
 * network), the real orchestrator over a SIMULATED provider adapter, and a fake terminal manager.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Part, Thread, WorktreeWorkspace } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { makeGitHubClient } from "../github/client.ts";
import { type FakeAnswer, fakeFetch } from "../github/testing.ts";
import { Orchestrator } from "../orchestration/Orchestrator.ts";
import { layerServices as layerPersistenceServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { gitEnv } from "../project/git.ts";
import { type LiveEvent, ProjectEvents } from "../project/ProjectEvents.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { AsyncQueue } from "../provider/AsyncQueue.ts";
import { ProviderAdapter, type ProviderEvent, type ProviderSessionConfig } from "../provider/ProviderAdapter.ts";
import { PrWatcher } from "../prWatch/PrWatcher.ts";
import { layerServices } from "../server.ts";
import { type Terminal, TerminalManager } from "../terminal/TerminalManager.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import {
  layer as layerLifecycle,
  onPrMergedHook,
  ThreadLifecycle,
  type ThreadLifecycleOptions,
  type ThreadLifecycleShape,
} from "./lifecycle.ts";
import { ThreadService, type ThreadServiceShape } from "./ThreadService.ts";

// Git on a busy Windows machine (antivirus) is slow: the CI is the reference.
setDefaultTimeout(180_000);

let base: string;
beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-lifecycle-test-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
}, 60_000);

let counter = 0;
const freshDir = (name: string) => {
  const dir = join(base, `${++counter}`, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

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

/** A commit dated in the future, so the "work after the thread was created" check holds. */
const commitFile = (dir: string, file: string, content: string, message: string) => {
  writeFileSync(join(dir, file), content);
  git(dir, "add", ".");
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", message], {
    cwd: dir,
    env: { ...testEnv, GIT_COMMITTER_DATE: new Date(Date.now() + 60_000).toISOString() },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git commit: ${result.stderr}`);
};

/** A bare "remote" with one commit on `main`, the project (a clone) and a seed that pushes to it. */
const makeRemoteSetup = () => {
  const remote = freshDir("origin.git");
  git(remote, "init", "-q", "--bare", "-b", "main");
  const seed = freshDir("seed");
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README.md"), "# test\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "-q", "origin", "main");
  const project = join(freshDir("clones"), "app");
  git(base, "clone", "-q", remote, project);
  return { remote, seed, project };
};

// --- the simulated agent ------------------------------------------------------------------------

class FakeProvider {
  readonly opens: Array<ProviderSessionConfig> = [];
  closes = 0;
  #sessions = 0;

  readonly layer = Layer.succeed(
    ProviderAdapter,
    ProviderAdapter.of({
      provider: "claude",
      status: async () => ({
        claude: { installed: true, loggedIn: true, version: "2.1.400", outdated: false, minVersion: "2.1.326" },
        git: { installed: true, version: "2.52.0" },
      }),
      open: (config) => {
        this.opens.push(config);
        const sessionId = config.resumeSessionId ?? `session-${++this.#sessions}`;
        const events = new AsyncQueue<ProviderEvent>();
        let turn = 0;
        return {
          events,
          send: () => {
            turn += 1;
            events.push({ type: "session.started", sessionId });
            events.push({ type: "content.started", itemId: `t${turn}`, kind: "text" });
            events.push({ type: "content.completed", itemId: `t${turn}`, text: "ok" });
            events.push({ type: "turn.completed", outcome: "success" });
          },
          interrupt: async () => {},
          respond: async () => false,
          close: () => {
            this.closes += 1;
            events.close();
          },
        };
      },
    }),
  );
}

// --- the terminals --------------------------------------------------------------------------------

const fakeTerminals = (open: Array<Terminal>, closed: Array<string>) =>
  Layer.succeed(
    TerminalManager,
    TerminalManager.of({
      create: () => Effect.die("not in these tests"),
      write: () => Effect.void,
      resize: () => Effect.void,
      close: (id) =>
        Effect.sync(() => {
          closed.push(id);
          const index = open.findIndex((terminal) => terminal.id === id);
          if (index >= 0) open.splice(index, 1);
        }),
      get: () => Effect.die("not in these tests"),
      history: () => Effect.die("not in these tests"),
      list: Effect.sync(() => [...open]),
      events: Stream.empty,
      subscribe: Effect.die("not in these tests"),
    }),
  );

// --- the app ----------------------------------------------------------------------------------------

type Services = ThreadLifecycle | ThreadService | ProjectService | Orchestrator | PrWatcher | SqlClient.SqlClient;

interface App {
  readonly run: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<A>;
  readonly exit: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<Exit.Exit<A, E>>;
  readonly events: Array<LiveEvent>;
  readonly provider: FakeProvider;
  readonly terminals: Array<Terminal>;
  readonly closedTerminals: Array<string>;
  readonly worktreesDir: string;
  readonly close: () => Promise<void>;
}

const apps: Array<App> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(References.MinimumLogLevel, process.env.LC_DEBUG ? "Info" : "Error"));

/** A simulated GitHub API for the PR watch (no network): URL → answers. Read at call time. */
type Routes = Record<string, FakeAnswer | ReadonlyArray<FakeAnswer>>;

async function boot(options: ThreadLifecycleOptions = {}, github: Routes = {}): Promise<App> {
  const dataDir = freshDir("data");
  const worktreesDir = join(dataDir, "worktrees");
  const scope = Effect.runSync(Scope.make());
  const provider = new FakeProvider();
  const terminals: Array<Terminal> = [];
  const closedTerminals: Array<string> = [];
  const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Título") }));
  // Wired as in `server.ts`: the PR watch calls the life cycle when a PR is merged.
  const merged = onPrMergedHook();
  const services = layerServices({
    prWatch: {
      client: makeGitHubClient({ fetch: fakeFetch(github).fetch, retries: 0 }),
      token: { env: { GH_TOKEN: "ghp_test_not_a_real_token_0000000000" }, ghToken: async () => null },
      autoStart: false,
      onPrMerged: merged.onPrMerged,
    },
    titleGenerator: fakeTitles,
    provider: provider.layer,
    projects: { env: testEnv },
    threads: { env: testEnv, worktreesDir },
    orchestrator: { attachmentsDir: join(dataDir, "attachments") },
    // No setup in these repositories: nothing is detected.
    worktreeSetup: { detect: { which: () => null } },
  });
  const app = merged.bind.pipe(
    Layer.provideMerge(
      layerLifecycle({
        worktreesDir,
        env: testEnv,
        sweepOnStart: false,
        sweepIntervalMs: 0,
        orphanMinAgeMs: 0,
        ...options,
      }),
    ),
    Layer.provideMerge(fakeTerminals(terminals, closedTerminals)),
    Layer.provideMerge(services),
    Layer.provideMerge(layerPersistenceServices),
    Layer.provideMerge(Sqlite.layerFromDataDir(dataDir)),
  );
  const context = await Effect.runPromise(quiet(Layer.buildWithScope(app, scope)));
  const events: Array<LiveEvent> = [];
  const bus = Context.get(context, ProjectEvents);
  const subscription = await Effect.runPromise(bus.subscribe.pipe(Effect.provideService(Scope.Scope, scope)));
  Effect.runFork(
    Effect.forever(Effect.map(PubSub.take(subscription), (event) => events.push(event))).pipe(Effect.forkIn(scope)),
  );
  let closed = false;
  const result: App = {
    run: (effect) => Effect.runPromiseWith(context)(quiet(effect)),
    exit: (effect) => Effect.runPromiseExitWith(context)(quiet(effect)),
    events,
    provider,
    terminals,
    closedTerminals,
    worktreesDir,
    close: async () => {
      if (closed) return;
      closed = true;
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
  apps.push(result);
  return result;
}

const failureTag = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success";
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  return reason && reason._tag === "Fail" ? (reason.error as { _tag: string })._tag : "defect";
};

async function waitFor<A>(check: () => Promise<A | undefined | false>, timeoutMs = 20_000): Promise<A> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const createThread = (app: App, dir: string, mode: "worktree" | "folder" = "worktree") =>
  app.run(
    Effect.gen(function* () {
      const project = yield* (yield* ProjectService).addFolder(dir);
      return yield* (yield* ThreadService).create({ projectId: project.id, mode });
    }),
  );

const withThreads = <A, E>(app: App, f: (t: ThreadServiceShape) => Effect.Effect<A, E>) =>
  app.run(
    Effect.gen(function* () {
      return yield* f(yield* ThreadService);
    }),
  );
const withOrchestrator = <A, E>(app: App, f: (o: Orchestrator["Service"]) => Effect.Effect<A, E>) =>
  app.run(
    Effect.gen(function* () {
      return yield* f(yield* Orchestrator);
    }),
  );
const find = (app: App, id: string) => withThreads(app, (t) => t.find(id));
const detail = (app: App, id: string) => withThreads(app, (t) => t.get(id));
const lifecycle = <A, E>(app: App, f: (l: ThreadLifecycleShape) => Effect.Effect<A, E>) =>
  app.exit(
    Effect.gen(function* () {
      return yield* f(yield* ThreadLifecycle);
    }),
  );
const ok = async <A, E>(app: App, f: (l: ThreadLifecycleShape) => Effect.Effect<A, E>) => {
  const exit = await lifecycle(app, f);
  if (Exit.isFailure(exit)) throw new Error(`unexpected failure: ${String(exit.cause)}`);
  return exit.value;
};
const markers = async (app: App, id: string) =>
  (await detail(app, id)).messages.flatMap((message) =>
    message.parts.flatMap((part: Part) => (part.type === "marker" ? [part.kind] : [])),
  );
const worktreeOf = (thread: Thread) => thread.workspace as WorktreeWorkspace;
const hasBranch = (repo: string, branch: string) =>
  spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo, env: testEnv }).status ===
  0;

// --- archive ------------------------------------------------------------------------------------------

describe("thread.archive", () => {
  test("clean worktree: removed, branch kept, thread archived and out of the default list", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    commitFile(workspace.path, "feature.txt", "work\n", "feat: work");
    app.terminals.push(
      { id: "inside", title: "t", cwd: join(workspace.path, "src"), cols: 80, rows: 24, status: "running" },
      { id: "elsewhere", title: "t", cwd: project, cols: 80, rows: 24, status: "running" },
    );

    const archived = await ok(app, (l) => l.archive({ id: thread.id, removeWorktree: true }));
    expect(archived.status).toBe("archived");
    expect(archived.archivedAt).toBeString();
    expect(existsSync(workspace.path)).toBe(false);
    // The commit is not lost: the branch stays.
    expect(hasBranch(project, workspace.branch)).toBe(true);
    expect(git(project, "worktree", "list")).not.toContain(thread.slug);
    expect(app.closedTerminals).toEqual(["inside"]);
    expect(await markers(app, thread.id)).toContain("worktree-removed");

    // The bus is read by a fiber of its own: the event may land a moment later.
    const archivedEvent = await waitFor(async () => app.events.find((event) => event.type === "thread.archived"));
    expect(archivedEvent.seq).toBeNumber();
    expect(archivedEvent.payload).toMatchObject({ reason: "manual", worktreeRemoved: true });

    const listed = await withThreads(app, (t) => t.list({ projectId: thread.projectId }));
    expect(listed.map((t) => t.id)).not.toContain(thread.id);
    const all = await withThreads(app, (t) => t.list({ projectId: thread.projectId, includeArchived: true }));
    expect(all.map((t) => t.id)).toContain(thread.id);
  });

  test("uncommitted changes: WorktreeDirty without force (nothing touched); force removes it", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    writeFileSync(join(workspace.path, "untracked.txt"), "draft\n");

    const refused = await lifecycle(app, (l) => l.archive({ id: thread.id, removeWorktree: true }));
    expect(failureTag(refused)).toBe("WorktreeDirty");
    expect(existsSync(join(workspace.path, "untracked.txt"))).toBe(true);
    expect((await find(app, thread.id)).status).not.toBe("archived");

    await ok(app, (l) => l.archive({ id: thread.id, removeWorktree: true, force: true }));
    expect(existsSync(workspace.path)).toBe(false);
    expect(hasBranch(project, workspace.branch)).toBe(true);
    expect((await find(app, thread.id)).status).toBe("archived");
  });

  test("keeping the worktree: it stays, and the orphan sweep leaves it alone", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);

    await ok(app, (l) => l.archive({ id: thread.id, removeWorktree: false }));
    expect(existsSync(workspace.path)).toBe(true);
    expect((await find(app, thread.id)).status).toBe("archived");

    const swept = await ok(app, (l) => l.sweep);
    expect(swept.orphans).toBe(0);
    expect(existsSync(workspace.path)).toBe(true);
  });

  test("a folder thread is archived without touching the folder", async () => {
    const dir = freshDir("plain");
    writeFileSync(join(dir, "notes.txt"), "keep me\n");
    const app = await boot();
    const thread = await createThread(app, dir, "folder");
    app.terminals.push({ id: "here", title: "t", cwd: dir, cols: 80, rows: 24, status: "running" });

    const archived = await ok(app, (l) => l.archive({ id: thread.id, removeWorktree: true }));
    expect(archived.status).toBe("archived");
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("keep me\n");
    expect(app.closedTerminals).toEqual([]);
  });

  test("a running turn is interrupted and its session closed", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    await withOrchestrator(app, (o) =>
      o.send({ threadId: thread.id, parts: [{ type: "text", text: "olá" }], delivery: "auto" }),
    );
    await waitFor(async () => (await find(app, thread.id)).providerSessionId);
    await ok(app, (l) => l.archive({ id: thread.id, removeWorktree: true }));
    expect(app.provider.closes).toBe(1);
  });
});

// --- reopen ---------------------------------------------------------------------------------------------

describe("thread.unarchive", () => {
  test("recreates the worktree from the local branch, and the agent resumes the saved session", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    commitFile(workspace.path, "feature.txt", "work\n", "feat: work");

    await withOrchestrator(app, (o) =>
      o.send({ threadId: thread.id, parts: [{ type: "text", text: "primeira" }], delivery: "auto" }),
    );
    const sessionId = await waitFor(async () => {
      const current = await find(app, thread.id);
      return current.status === "idle" ? current.providerSessionId : undefined;
    });
    expect(sessionId).toBe("session-1");

    await ok(app, (l) => l.archive({ id: thread.id, removeWorktree: true }));
    expect(existsSync(workspace.path)).toBe(false);

    const reopened = await ok(app, (l) => l.unarchive({ id: thread.id }));
    expect(reopened.thread.status).toBe("idle");
    expect(reopened.thread.archivedAt).toBeUndefined();
    expect(readFileSync(join(workspace.path, "feature.txt"), "utf8")).toBe("work\n");
    expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(workspace.branch);

    await withOrchestrator(app, (o) =>
      o.send({ threadId: thread.id, parts: [{ type: "text", text: "de volta" }], delivery: "auto" }),
    );
    await waitFor(async () => app.provider.opens.length === 2);
    expect(app.provider.opens[1]?.resumeSessionId).toBe("session-1");
    expect(app.provider.opens[1]?.cwd).toBe(workspace.path);
  });

  test("without the local branch, recreates it from origin", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    commitFile(workspace.path, "feature.txt", "pushed\n", "feat: pushed");
    git(workspace.path, "push", "-q", "-u", "origin", workspace.branch);

    await ok(app, (l) => l.archive({ id: thread.id, removeWorktree: true }));
    git(project, "branch", "-D", workspace.branch);

    await ok(app, (l) => l.unarchive({ id: thread.id }));
    expect(readFileSync(join(workspace.path, "feature.txt"), "utf8")).toBe("pushed\n");
    expect(hasBranch(project, workspace.branch)).toBe(true);
  });

  test("with the branch gone everywhere: GitError, the thread stays archived", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    await ok(app, (l) => l.archive({ id: thread.id, removeWorktree: true }));
    git(project, "branch", "-D", workspace.branch);

    const exit = await lifecycle(app, (l) => l.unarchive({ id: thread.id }));
    expect(failureTag(exit)).toBe("GitError");
    expect((await find(app, thread.id)).status).toBe("archived");
  });

  test("a kept worktree is reused as it is", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    writeFileSync(join(workspace.path, "draft.txt"), "still here\n");
    await ok(app, (l) => l.archive({ id: thread.id, removeWorktree: false }));
    const reopened = await ok(app, (l) => l.unarchive({ id: thread.id }));
    expect(reopened.thread.status).toBe("idle");
    expect(readFileSync(join(workspace.path, "draft.txt"), "utf8")).toBe("still here\n");
  });
});

// --- cleanup after a merge ----------------------------------------------------------------------------

describe("onPrMerged", () => {
  /** Pushes the thread branch and merges it into `origin/main` with a merge commit (from the seed). */
  const mergeOnRemote = (seed: string, branch: string) => {
    git(seed, "fetch", "-q", "origin");
    git(seed, "merge", "-q", "--no-ff", "-m", "Merge PR", `origin/${branch}`);
    git(seed, "push", "-q", "origin", "main");
  };

  test("merged and clean: worktree removed, branch deleted, thread archived with the marker", async () => {
    const { project, seed } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    commitFile(workspace.path, "feature.txt", "merged\n", "feat: merged");
    git(workspace.path, "push", "-q", "-u", "origin", workspace.branch);
    mergeOnRemote(seed, workspace.branch);

    const outcome = await ok(app, (l) => l.onPrMerged(thread.id));
    expect(outcome).toBe("archived");
    expect(existsSync(workspace.path)).toBe(false);
    expect(hasBranch(project, workspace.branch)).toBe(false);
    const after = await find(app, thread.id);
    expect(after.status).toBe("archived");
    expect(await markers(app, thread.id)).toContain("worktree-removed");
    const archivedEvent = await waitFor(async () => app.events.find((event) => event.type === "thread.archived"));
    expect(archivedEvent.payload).toMatchObject({ reason: "merged", worktreeRemoved: true });
  });

  test("an unpushed commit is never lost: the card instead, once", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    commitFile(workspace.path, "feature.txt", "pushed\n", "feat: pushed");
    git(workspace.path, "push", "-q", "-u", "origin", workspace.branch);
    commitFile(workspace.path, "later.txt", "local only\n", "feat: local only");

    expect(await ok(app, (l) => l.onPrMerged(thread.id))).toBe("notified");
    expect(existsSync(join(workspace.path, "later.txt"))).toBe(true);
    expect(hasBranch(project, workspace.branch)).toBe(true);
    expect((await find(app, thread.id)).status).not.toBe("archived");
    expect((await find(app, thread.id)).cleanup).toBe("notified");
    expect(await markers(app, thread.id)).toEqual([]);
    const notification = await waitFor(async () => app.events.find((event) => event.type === "notification"));
    expect(notification.seq).toBeNull();

    // Shown once.
    expect(await ok(app, (l) => l.onPrMerged(thread.id))).toBe("kept");
    expect((await find(app, thread.id)).cleanup).toBe("notified");
  });

  test("uncommitted changes: the card, nothing removed; 'Manter' silences it", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    writeFileSync(join(workspace.path, "README.md"), "# edited\n");

    expect(await ok(app, (l) => l.onPrMerged(thread.id))).toBe("notified");
    expect(readFileSync(join(workspace.path, "README.md"), "utf8")).toBe("# edited\n");

    await ok(app, (l) => l.keepWorktree(thread.id));
    expect(await ok(app, (l) => l.onPrMerged(thread.id))).toBe("kept");
    expect(existsSync(workspace.path)).toBe(true);
  });

  test("squash merge with the remote branch deleted: the PR head proves nothing is lost", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    commitFile(workspace.path, "feature.txt", "squashed\n", "feat: squashed");
    git(workspace.path, "push", "-q", "-u", "origin", workspace.branch);
    const head = git(workspace.path, "rev-parse", "HEAD");
    // GitHub deletes the branch after the merge; the next fetch prunes it here.
    git(project, "push", "-q", "origin", "--delete", workspace.branch);
    git(project, "fetch", "-q", "--prune", "origin");

    // Without the PR head, the commit is only local as far as git can tell: the card.
    expect(await ok(app, (l) => l.onPrMerged(thread.id))).toBe("notified");
    // A head that does not contain the branch proves nothing.
    const base = git(project, "rev-parse", "origin/main");
    expect(await ok(app, (l) => l.onPrMerged(thread.id, { headSha: base }))).toBe("kept");
    expect(await ok(app, (l) => l.onPrMerged(thread.id, { headSha: head }))).toBe("archived");
    expect(existsSync(workspace.path)).toBe(false);
    expect(hasBranch(project, workspace.branch)).toBe(false);
  });

  test("an explicit merge archives a clean worktree and keeps its local branch", async () => {
    const { project } = makeRemoteSetup();
    const api = "https://api.github.com/repos/acme/app";
    const github: Routes = {};
    const app = await boot({}, github);
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    const sha = git(workspace.path, "rev-parse", "HEAD");
    const url = "https://github.com/acme/app/pull/7";
    github[`${api}/pulls/7`] = {
      status: 200,
      body: { number: 7, html_url: url, state: "open", head: { ref: workspace.branch, sha }, base: { ref: "main" } },
    };
    github[`${api}/commits/${sha}/check-runs?per_page=100`] = { status: 200, body: { check_runs: [] } };
    github[`${api}/commits/${sha}/status?per_page=100`] = { status: 200, body: { statuses: [] } };
    github[`${api}/pulls/7/merge`] = { status: 200, body: { merged: true, sha } };
    await app.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE projects SET remote_url = 'https://github.com/acme/app.git' WHERE id = ${thread.projectId}`;
        yield* (yield* ThreadService).setPr({ id: thread.id, pr: { number: 7, url, state: "open", checks: "none" } });
        yield* (yield* PrWatcher).review.merge({ threadId: thread.id, method: "rebase", expectedHeadSha: sha });
      }),
    );
    expect((await find(app, thread.id)).status).toBe("archived");
    expect(existsSync(workspace.path)).toBe(false);
    expect(hasBranch(project, workspace.branch)).toBe(true);
  });

  test("wired to the PR watch: a PR merged on GitHub archives the thread", async () => {
    const { project } = makeRemoteSetup();
    const api = "https://api.github.com/repos/acme/app";
    const github: Routes = {};
    const app = await boot({}, github);
    const thread = await createThread(app, project);
    const workspace = worktreeOf(thread);
    commitFile(workspace.path, "feature.txt", "done\n", "feat: done");
    git(workspace.path, "push", "-q", "-u", "origin", workspace.branch);
    const head = git(workspace.path, "rev-parse", "HEAD");
    // The project as if `origin` were on GitHub (the real remote is the bare folder).
    await app.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE projects SET remote_url = 'https://github.com/acme/app.git' WHERE id = ${thread.projectId}`;
      }),
    );
    await withThreads(app, (t) =>
      t.setPr({
        id: thread.id,
        pr: { number: 7, url: "https://github.com/acme/app/pull/7", state: "open", checks: "none" },
      }),
    );
    github[`${api}/pulls/7`] = {
      status: 200,
      body: {
        number: 7,
        html_url: "https://github.com/acme/app/pull/7",
        state: "closed",
        merged: true,
        merged_at: "2026-12-12T10:01:00Z",
        draft: false,
        mergeable: null,
        head: { sha: head },
      },
    };
    github[`${api}/commits/${head}/check-runs?per_page=100`] = {
      status: 200,
      body: { total_count: 0, check_runs: [] },
    };
    github[`${api}/commits/${head}/status?per_page=100`] = { status: 200, body: { state: "success", statuses: [] } };
    github[`${api}/pulls/7/reviews?per_page=100`] = { status: 200, body: [] };
    github[`${api}/pulls/7/comments?per_page=100`] = { status: 200, body: [] };

    await app.run(
      Effect.gen(function* () {
        yield* (yield* PrWatcher).sweep;
      }),
    );
    const after = await waitFor(async () => {
      const current = await find(app, thread.id);
      return current.status === "archived" ? current : undefined;
    });
    expect(after.pr?.state).toBe("merged");
    expect(existsSync(workspace.path)).toBe(false);
    expect(hasBranch(project, workspace.branch)).toBe(false);
  });

  test("off by configuration: nothing happens", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot({ autoCleanup: false });
    const thread = await createThread(app, project);
    expect(await ok(app, (l) => l.onPrMerged(thread.id))).toBe("skipped");
    expect(existsSync(worktreeOf(thread).path)).toBe(true);
  });

  test("the sweep finds a branch already in origin/main, and a PR recorded as merged", async () => {
    const { project, seed } = makeRemoteSetup();
    const app = await boot();
    const merged = await createThread(app, project);
    const mergedWs = worktreeOf(merged);
    commitFile(mergedWs.path, "a.txt", "a\n", "feat: a");
    git(mergedWs.path, "push", "-q", "-u", "origin", mergedWs.branch);
    mergeOnRemote(seed, mergedWs.branch);

    const viaPr = await createThread(app, project);
    const viaPrWs = worktreeOf(viaPr);
    commitFile(viaPrWs.path, "b.txt", "b\n", "feat: b");
    git(viaPrWs.path, "push", "-q", "-u", "origin", viaPrWs.branch);
    await withThreads(app, (t) =>
      t.setPr({ id: viaPr.id, pr: { number: 7, url: "https://example.test/7", state: "merged", checks: "none" } }),
    );

    // A fresh thread is trivially "in" its own base: never cleaned.
    const fresh = await createThread(app, project);

    const result = await ok(app, (l) => l.sweep);
    expect(result.archived).toBe(2);
    expect((await find(app, merged.id)).status).toBe("archived");
    expect((await find(app, viaPr.id)).status).toBe("archived");
    expect((await find(app, fresh.id)).status).not.toBe("archived");
    expect(existsSync(worktreeOf(fresh).path)).toBe(true);
  });
});

// --- orphan worktrees ---------------------------------------------------------------------------------

describe("sweep of orphan worktrees", () => {
  test("removes clean orphans only, inside the worktrees folder only", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const repoDir = join(app.worktreesDir, "app");
    mkdirSync(repoDir, { recursive: true });

    const clean = join(repoDir, "orphan-clean");
    git(project, "worktree", "add", "-q", "-b", "dsr/orphan-clean", clean);
    const dirty = join(repoDir, "orphan-dirty");
    git(project, "worktree", "add", "-q", "-b", "dsr/orphan-dirty", dirty);
    writeFileSync(join(dirty, "draft.txt"), "unsaved\n");
    const plain = join(repoDir, "not-a-worktree");
    mkdirSync(plain);
    writeFileSync(join(plain, "file.txt"), "mine\n");
    const outside = join(freshDir("elsewhere"), "outside");
    git(project, "worktree", "add", "-q", "-b", "dsr/outside", outside);

    const result = await ok(app, (l) => l.sweep);
    expect(result.orphans).toBe(1);
    expect(existsSync(clean)).toBe(false);
    expect(hasBranch(project, "dsr/orphan-clean")).toBe(true);
    expect(readFileSync(join(dirty, "draft.txt"), "utf8")).toBe("unsaved\n");
    expect(readFileSync(join(plain, "file.txt"), "utf8")).toBe("mine\n");
    expect(existsSync(outside)).toBe(true);
  });

  test("a young orphan (a thread being created) is left alone", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot({ orphanMinAgeMs: 60 * 60_000 });
    const repoDir = join(app.worktreesDir, "app");
    mkdirSync(repoDir, { recursive: true });
    const young = join(repoDir, "young");
    git(project, "worktree", "add", "-q", "-b", "dsr/young", young);
    expect((await ok(app, (l) => l.sweep)).orphans).toBe(0);
    expect(existsSync(young)).toBe(true);
  });

  test("never follows a junction or symbolic link out of the worktree", async () => {
    const { project } = makeRemoteSetup();
    const app = await boot();
    const repoDir = join(app.worktreesDir, "app");
    mkdirSync(repoDir, { recursive: true });
    const orphan = join(repoDir, "linked");
    git(project, "worktree", "add", "-q", "-b", "dsr/linked", orphan);
    // An ignored `node_modules` that is a link to a folder outside (as package managers make).
    const target = freshDir("precious");
    writeFileSync(join(target, "keep.txt"), "precious\n");
    writeFileSync(join(orphan, ".gitignore"), "node_modules\n");
    git(orphan, "add", ".gitignore");
    git(orphan, "commit", "-q", "-m", "ignore");
    symlinkSync(target, join(orphan, "node_modules"), "junction");

    expect((await ok(app, (l) => l.sweep)).orphans).toBe(1);
    expect(existsSync(orphan)).toBe(false);
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("precious\n");
  });
});
