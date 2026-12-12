/**
 * `diff.*` and `git.changed` against real repositories: a bare "remote" with `main`, a clone added as
 * a project and a thread in its own worktree. No network, no model.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AdeEvent, DiffFile, Thread } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as Scope from "effect/Scope";

import { layerServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { gitEnv } from "../project/git.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import * as ProjectServiceModule from "../project/ProjectService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import * as ThreadServiceModule from "../thread/ThreadService.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { DiffService, type DiffServiceOptions, layer } from "./DiffService.ts";
import { classify, watchWorktree } from "./worktreeWatcher.ts";

let base: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-diff-test-")));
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

const LINES = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");

/** A bare remote with `main` (README, src/app.ts, old.txt, gone.txt), and a clone of it. */
const makeProject = () => {
  const remote = freshDir("origin.git");
  git(remote, "init", "-q", "--bare", "-b", "main");
  const seed = freshDir("seed");
  git(seed, "init", "-q", "-b", "main");
  mkdirSync(join(seed, "src"));
  writeFileSync(join(seed, "README.md"), "# app\n");
  writeFileSync(join(seed, "src", "app.ts"), "export const a = 1;\n");
  writeFileSync(join(seed, "old.txt"), `${LINES}\n`);
  writeFileSync(join(seed, "gone.txt"), "bye\n");
  writeFileSync(join(seed, ".gitignore"), "*.log\nbuild/\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "-q", "origin", "main");
  const project = join(freshDir("clones"), "app");
  git(base, "clone", "-q", remote, project);
  return project;
};

const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Diff") }));

interface Harness {
  readonly diff: Context.Service.Shape<typeof DiffService>;
  readonly thread: Thread;
  readonly cwd: string;
  readonly events: AdeEvent[];
  run<A, E>(effect: Effect.Effect<A, E, DiffService | ProjectEvents>): Promise<A>;
  exit<A, E>(effect: Effect.Effect<A, E, DiffService | ProjectEvents>): Promise<Exit.Exit<A, E>>;
  changedCount(): number;
  dispose(): Promise<void>;
}

const harnesses: Array<Harness> = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
});

const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(References.MinimumLogLevel, "Error"));

/** Builds the services in a scope that stays open, with a project and a thread on it. */
const makeHarness = async (options: DiffServiceOptions = {}): Promise<Harness> => {
  const project = makeProject();
  const services = layer({ env: testEnv, debounceMs: 150, ...options }).pipe(
    Layer.provideMerge(
      ThreadServiceModule.layer({ env: testEnv, worktreesDir: freshDir("worktrees"), titleTimeoutMs: 2000 }),
    ),
    Layer.provide(fakeTitles),
    Layer.provideMerge(ProjectServiceModule.layer({ env: testEnv })),
    Layer.provideMerge(layerServices),
    Layer.provideMerge(Sqlite.layerMemory),
  );
  const scope = Effect.runSync(Scope.make());
  const context = await Effect.runPromise(quiet(Layer.buildWithScope(services, scope)));
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.runPromise(quiet(effect.pipe(Effect.provide(context as Context.Context<R>))));
  const exit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.runPromise(quiet(Effect.exit(effect.pipe(Effect.provide(context as Context.Context<R>)))));

  const events: AdeEvent[] = [];
  const subscriptionScope = Effect.runSync(Scope.make());
  const live = Context.get(context, ProjectEvents);
  const subscription = await Effect.runPromise(
    live.subscribe.pipe(Effect.provideService(Scope.Scope, subscriptionScope)),
  );
  const reader = Effect.runFork(
    Effect.forever(Effect.map(PubSub.take(subscription), (event) => void events.push(event as AdeEvent))),
  );

  const thread = await run(
    Effect.gen(function* () {
      const added = yield* (yield* ProjectService).addFolder(project);
      return yield* (yield* ThreadService).create({ projectId: added.id, text: "Mexe no app" });
    }),
  );
  if (thread.workspace.kind !== "worktree") throw new Error("expected a worktree");
  const harness: Harness = {
    diff: Context.get(context, DiffService),
    thread,
    cwd: thread.workspace.path,
    events,
    run,
    exit,
    changedCount: () =>
      events.filter(
        (event) => event.type === "git.changed" && (event.payload as { threadId: string }).threadId === thread.id,
      ).length,
    dispose: async () => {
      await Effect.runPromise(quiet(Scope.close(scope, Exit.void)));
      await Effect.runPromise(Fiber.interrupt(reader));
      await Effect.runPromise(Scope.close(subscriptionScope, Exit.void));
    },
  };
  harnesses.push(harness);
  return harness;
};

const byPath = (files: ReadonlyArray<DiffFile>) => Object.fromEntries(files.map((file) => [file.path, file]));

const failureTag = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success";
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  return reason && reason._tag === "Fail" ? (reason.error as { _tag: string })._tag : "defect";
};

const until = async (check: () => boolean, timeoutMs: number, what: string) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
};

const T = 60_000;

describe("diff.get", () => {
  test(
    "merge-base shows commits and uncommitted changes; head only the uncommitted ones, untracked included",
    async () => {
      const h = await makeHarness();
      // Committed in the thread's branch.
      writeFileSync(join(h.cwd, "src", "app.ts"), "export const a = 2;\n");
      git(h.cwd, "commit", "-q", "-am", "muda a");
      // Uncommitted: a modification, a deletion, a staged new file, an untracked one and an ignored one.
      writeFileSync(join(h.cwd, "README.md"), "# app\n\nmais\n");
      rmSync(join(h.cwd, "gone.txt"));
      writeFileSync(join(h.cwd, "staged.txt"), "staged\n");
      git(h.cwd, "add", "staged.txt");
      mkdirSync(join(h.cwd, "docs"));
      writeFileSync(join(h.cwd, "docs", "novo.md"), "um\ndois\n");
      writeFileSync(join(h.cwd, "debug.log"), "ignored\n");

      const all = await h.run(h.diff.get({ threadId: h.thread.id }));
      expect(all.base).toBe("merge-base");
      expect(all.baseRef).toBe("origin/main");
      expect(all.baseSha).toBe(git(h.cwd, "rev-parse", "origin/main"));
      const files = byPath(all.files);
      expect(Object.keys(files).sort()).toEqual(["README.md", "docs/novo.md", "gone.txt", "src/app.ts", "staged.txt"]);
      expect(files["src/app.ts"]).toMatchObject({ status: "M", additions: 1, deletions: 1, binary: false });
      expect(files["README.md"]).toMatchObject({ status: "M", additions: 2, deletions: 0 });
      expect(files["gone.txt"]).toMatchObject({ status: "D", additions: 0, deletions: 1 });
      expect(files["staged.txt"]).toMatchObject({ status: "A", additions: 1 });
      expect(files["docs/novo.md"]).toMatchObject({ status: "A", additions: 2, deletions: 0 });
      // The list comes without patches.
      expect(all.files.every((file) => file.patch === undefined)).toBe(true);

      const head = await h.run(h.diff.get({ threadId: h.thread.id, base: "head" }));
      expect(head.baseSha).toBe(git(h.cwd, "rev-parse", "HEAD"));
      expect(head.baseRef).toBeUndefined();
      expect(head.files.map((file) => file.path).sort()).toEqual([
        "README.md",
        "docs/novo.md",
        "gone.txt",
        "staged.txt",
      ]);

      // The real index was not touched: the untracked file is still untracked.
      expect(git(h.cwd, "status", "--porcelain", "--", "docs")).toBe("?? docs/");
    },
    T,
  );

  test(
    "patches: unified, same as git diff, on demand by path",
    async () => {
      const h = await makeHarness();
      writeFileSync(join(h.cwd, "README.md"), "# app\n\nmais\n");
      writeFileSync(join(h.cwd, "novo.txt"), "oi\n");

      const one = await h.run(h.diff.get({ threadId: h.thread.id, path: "README.md" }));
      expect(one.files).toHaveLength(1);
      expect(one.files[0]?.patch).toBe(`${git(h.cwd, "diff", "--no-color", "origin/main", "--", "README.md")}\n`);

      const all = await h.run(h.diff.get({ threadId: h.thread.id, patches: true }));
      const files = byPath(all.files);
      expect(files["README.md"]?.patch).toBe(one.files[0]?.patch);
      expect(files["novo.txt"]?.patch).toContain("new file mode");
      expect(files["novo.txt"]?.patch).toContain("+oi");
      expect(files["novo.txt"]?.patch?.startsWith("diff --git a/novo.txt b/novo.txt")).toBe(true);

      const none = await h.run(h.diff.get({ threadId: h.thread.id, path: "nada.txt" }));
      expect(none.files).toEqual([]);
    },
    T,
  );

  test(
    "renames come as R with the old path, also uncommitted and on disk only",
    async () => {
      const h = await makeHarness();
      git(h.cwd, "mv", "old.txt", "new.txt");
      const listed = await h.run(h.diff.get({ threadId: h.thread.id }));
      expect(listed.files).toEqual([
        { path: "new.txt", status: "R", from: "old.txt", additions: 0, deletions: 0, binary: false },
      ]);
      const one = await h.run(h.diff.get({ threadId: h.thread.id, path: "new.txt" }));
      expect(one.files[0]?.patch).toContain("rename from old.txt");
      expect(one.files[0]?.patch).toContain("rename to new.txt");

      // Renamed on disk without git mv, with a small edit: still a rename.
      git(h.cwd, "mv", "new.txt", "old.txt");
      rmSync(join(h.cwd, "old.txt"));
      writeFileSync(join(h.cwd, "moved.txt"), `${LINES}\nline 21\n`);
      const moved = await h.run(h.diff.get({ threadId: h.thread.id }));
      expect(moved.files).toEqual([
        { path: "moved.txt", status: "R", from: "old.txt", additions: 1, deletions: 0, binary: false },
      ]);
    },
    T,
  );

  test(
    "binary files are flagged and come without a patch",
    async () => {
      const h = await makeHarness();
      writeFileSync(join(h.cwd, "logo.bin"), Buffer.from([0, 1, 2, 3, 0, 255, 254, 0]));
      const result = await h.run(h.diff.get({ threadId: h.thread.id, patches: true }));
      expect(result.files).toEqual([{ path: "logo.bin", status: "A", additions: 0, deletions: 0, binary: true }]);
    },
    T,
  );

  test(
    "a large patch is cut at a line boundary and flagged; the total budget leaves the rest out",
    async () => {
      const h = await makeHarness({ maxPatchChars: 2000, maxTotalPatchChars: 2100 });
      writeFileSync(join(h.cwd, "a-big.txt"), `${Array.from({ length: 5000 }, (_, i) => `linha ${i}`).join("\n")}\n`);
      writeFileSync(join(h.cwd, "b-small.txt"), "x\n");
      writeFileSync(join(h.cwd, "c-small.txt"), "y\n");

      const one = await h.run(h.diff.get({ threadId: h.thread.id, path: "a-big.txt" }));
      const big = one.files[0];
      expect(big).toMatchObject({ path: "a-big.txt", additions: 5000, truncated: true });
      expect(big?.patch?.length).toBeLessThanOrEqual(2000);
      expect(big?.patch?.endsWith("\n")).toBe(true);

      const all = byPath((await h.run(h.diff.get({ threadId: h.thread.id, patches: true }))).files);
      expect(all["a-big.txt"]?.truncated).toBe(true);
      expect(all["a-big.txt"]?.patch).toBe(big?.patch);
      expect(all["b-small.txt"]).toMatchObject({ truncated: true });
      expect(all["b-small.txt"]?.patch).toBeUndefined();
      expect(all["c-small.txt"]).toMatchObject({ truncated: true });
      expect(all["c-small.txt"]?.patch).toBeUndefined();
    },
    T,
  );

  test(
    "an unknown thread is NotFound",
    async () => {
      const h = await makeHarness();
      expect(failureTag(await h.exit(h.diff.get({ threadId: "nope" })))).toBe("NotFound");
    },
    T,
  );
});

describe("diff.discardFile", () => {
  test(
    "restores modified and deleted files, removes new ones (untracked or staged), both sides of a rename",
    async () => {
      const h = await makeHarness();
      writeFileSync(join(h.cwd, "README.md"), "# mudou\n");
      git(h.cwd, "add", "README.md");
      writeFileSync(join(h.cwd, "README.md"), "# mudou de novo\n");
      rmSync(join(h.cwd, "gone.txt"));
      writeFileSync(join(h.cwd, "novo.txt"), "novo\n");
      writeFileSync(join(h.cwd, "staged.txt"), "staged\n");
      git(h.cwd, "add", "staged.txt");
      git(h.cwd, "mv", "old.txt", "new.txt");
      writeFileSync(join(h.cwd, "src", "app.ts"), "export const a = 3;\n");

      const tid = h.thread.id;
      await h.run(h.diff.discardFile({ threadId: tid, path: "README.md" }));
      await h.run(h.diff.discardFile({ threadId: tid, path: "gone.txt" }));
      await h.run(h.diff.discardFile({ threadId: tid, path: "novo.txt" }));
      await h.run(h.diff.discardFile({ threadId: tid, path: "staged.txt" }));
      await h.run(h.diff.discardFile({ threadId: tid, path: "new.txt", from: "old.txt" }));

      expect(readFileSync(join(h.cwd, "README.md"), "utf8")).toBe("# app\n");
      expect(readFileSync(join(h.cwd, "gone.txt"), "utf8")).toBe("bye\n");
      expect(existsSync(join(h.cwd, "novo.txt"))).toBe(false);
      expect(existsSync(join(h.cwd, "staged.txt"))).toBe(false);
      expect(existsSync(join(h.cwd, "new.txt"))).toBe(false);
      expect(readFileSync(join(h.cwd, "old.txt"), "utf8")).toBe(`${LINES}\n`);
      // Only the file not discarded is left.
      expect(git(h.cwd, "status", "--porcelain")).toBe("M src/app.ts");
      const after = await h.run(h.diff.get({ threadId: tid }));
      expect(after.files.map((file) => file.path)).toEqual(["src/app.ts"]);
      expect(h.changedCount()).toBeGreaterThanOrEqual(5);
    },
    T,
  );

  test(
    "refuses paths outside the worktree and touches nothing",
    async () => {
      const h = await makeHarness();
      const outside = join(h.cwd, "..", "outside.txt");
      writeFileSync(outside, "keep\n");
      writeFileSync(join(h.cwd, "README.md"), "# mudou\n");
      const tid = h.thread.id;
      for (const path of [
        "../outside.txt",
        "src/../../outside.txt",
        outside,
        "/etc/passwd",
        "C:/Windows/win.ini",
        ".git/config",
        ".GIT/HEAD",
        "",
      ]) {
        expect(failureTag(await h.exit(h.diff.discardFile({ threadId: tid, path })))).toBe("GitError");
      }
      // A bad `from` fails the whole call before anything is discarded.
      expect(
        failureTag(await h.exit(h.diff.discardFile({ threadId: tid, path: "README.md", from: "../outside.txt" }))),
      ).toBe("GitError");
      expect(readFileSync(outside, "utf8")).toBe("keep\n");
      expect(readFileSync(join(h.cwd, "README.md"), "utf8")).toBe("# mudou\n");
    },
    T,
  );
});

describe("git.changed", () => {
  test(
    "a write in a watched worktree emits once after the debounce; ignored files and .git do not count",
    async () => {
      const h = await makeHarness({ debounceMs: 200 });
      await h.run(h.diff.get({ threadId: h.thread.id }));
      expect(await h.run(h.diff.watching)).toEqual([h.thread.id]);
      await Bun.sleep(300);
      const before = h.changedCount();

      for (let i = 0; i < 5; i++) writeFileSync(join(h.cwd, "README.md"), `# app ${i}\n`);
      await until(() => h.changedCount() > before, 10_000, "git.changed");
      await Bun.sleep(600);
      // Five writes, one event (an antivirus touching the file afterwards may add one more).
      expect(h.changedCount() - before).toBeLessThanOrEqual(2);

      // Only ignored paths: no event. (First let late events of the writes above settle.)
      let settled = h.changedCount();
      for (;;) {
        await Bun.sleep(800);
        if (h.changedCount() === settled) break;
        settled = h.changedCount();
      }
      const quietFrom = h.changedCount();
      writeFileSync(join(h.cwd, "debug.log"), "ignored\n");
      mkdirSync(join(h.cwd, "build"));
      writeFileSync(join(h.cwd, "build", "out.js"), "x\n");
      await Bun.sleep(1000);
      expect(h.changedCount()).toBe(quietFrom);

      // A commit changes HEAD and the index (in the worktree's git dir, outside it).
      git(h.cwd, "commit", "-q", "-am", "readme");
      await until(() => h.changedCount() > quietFrom, 10_000, "git.changed after commit");
    },
    T,
  );

  test(
    "turn.finished and a finished ship emit it; archiving the thread releases the watcher",
    async () => {
      const h = await makeHarness({ debounceMs: 100 });
      const tid = h.thread.id;
      await h.run(
        Effect.gen(function* () {
          const events = yield* ProjectEvents;
          yield* events.publishEphemeral("turn.finished", { threadId: tid, turnId: "t1", outcome: "success" });
          yield* events.publishEphemeral("git.progress", { threadId: tid, step: "done" });
        }),
      );
      await until(() => h.changedCount() >= 2, 5000, "git.changed from turn and ship");

      await h.run(h.diff.watch(tid));
      expect(await h.run(h.diff.watching)).toEqual([tid]);
      await h.run(
        Effect.gen(function* () {
          const events = yield* ProjectEvents;
          yield* events.publishEphemeral("thread.updated", { thread: { ...h.thread, status: "archived" } });
        }),
      );
      await until(() => h.events.some((event) => event.type === "thread.updated"), 5000, "thread.updated");
      await Bun.sleep(100);
      expect(await h.run(h.diff.watching)).toEqual([]);

      // Released: writes no longer emit.
      const count = h.changedCount();
      writeFileSync(join(h.cwd, "README.md"), "# depois\n");
      await Bun.sleep(600);
      expect(h.changedCount()).toBe(count);
    },
    T,
  );

  test(
    "at most maxWatchers worktrees are watched; the least recently used goes first",
    async () => {
      const h = await makeHarness({ maxWatchers: 1 });
      const other = await h.run(
        Effect.gen(function* () {
          return yield* (yield* ThreadService).create({ projectId: h.thread.projectId, text: "Outra" });
        }) as Effect.Effect<Thread, never, never>,
      );
      await h.run(h.diff.watch(h.thread.id));
      await h.run(h.diff.watch(other.id));
      expect(await h.run(h.diff.watching)).toEqual([other.id]);
      await h.run(h.diff.release(other.id));
      expect(await h.run(h.diff.watching)).toEqual([]);
    },
    T,
  );
});

describe("worktree watcher", () => {
  test("classify: .git internals are skipped except HEAD and index", () => {
    expect(classify("src/a.ts")).toBe("file");
    expect(classify(".gitignore")).toBe("file");
    expect(classify(".git")).toBe("skip");
    expect(classify(".git/objects/ab/cdef")).toBe("skip");
    expect(classify(".git\\index")).toBe("git");
    expect(classify(".git/HEAD")).toBe("git");
  });

  test("close stops the events and the pending flush", async () => {
    const dir = freshDir("watched");
    const seen: Array<ReadonlyArray<string>> = [];
    const watcher = watchWorktree({ root: dir, debounceMs: 100, onChange: (change) => seen.push(change.paths) });
    writeFileSync(join(dir, "a.txt"), "a\n");
    await until(() => seen.length > 0, 5000, "a change");
    expect(seen.flat()).toContain("a.txt");
    writeFileSync(join(dir, "b.txt"), "b\n");
    watcher.close();
    const count = seen.length;
    writeFileSync(join(dir, "c.txt"), "c\n");
    await Bun.sleep(400);
    expect(seen.length).toBe(count);
  });
});
