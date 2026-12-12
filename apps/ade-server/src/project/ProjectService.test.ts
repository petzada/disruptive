import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { CloneProgress } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";

import { memoryTokenStore } from "../github/keyring.ts";
import { runCapturingLogs } from "../github/testing.ts";
import { EventStore } from "../persistence/EventStore.ts";
import { layerServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as SettingsService from "../settings/Settings.ts";
import { gitEnv } from "./git.ts";
import { ProjectEvents } from "./ProjectEvents.ts";
import { layer, ProjectService, type ProjectServiceOptions } from "./ProjectService.ts";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-03-01T12:00:00.000Z");
const SECRET = "ghp_test_secret_never_persisted";

let base: string;

beforeAll(() => {
  // realpath: on Windows the temp dir may be an 8.3 short path (RUNNER~1).
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-projects-test-")));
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

/** A repository with one commit on `branch`. */
const makeRepo = (name: string, branch = "main") => {
  const dir = freshDir(name);
  git(dir, "init", "-q", "-b", branch);
  writeFileSync(join(dir, "README.md"), "# test\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
};

const run = <A, E>(
  effect: Effect.Effect<A, E, ProjectService | EventStore | ProjectEvents>,
  options: ProjectServiceOptions = {},
) =>
  Effect.runPromiseExit(
    effect.pipe(
      Effect.provide(
        layer({ env: testEnv, ...options }).pipe(
          Layer.provideMerge(layerServices),
          Layer.provideMerge(Sqlite.layerMemory),
        ),
      ),
      Effect.provideService(References.MinimumLogLevel, "Error"),
    ),
  );

const ok = async <A, E>(
  effect: Effect.Effect<A, E, ProjectService | EventStore | ProjectEvents>,
  options?: ProjectServiceOptions,
) => {
  const exit = await run(effect, options);
  if (Exit.isFailure(exit)) throw new Error(`unexpected failure: ${String(exit.cause)}`);
  return exit.value;
};

const withProjects = <A, E>(f: (projects: ProjectService["Service"]) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* f(yield* ProjectService);
  });

const failureTag = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success";
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  return error && error._tag === "Fail" ? (error.error as { _tag: string })._tag : "defect";
};

describe("project.addFolder", () => {
  test("adds a git repo with its default branch and origin, and records project.added", async () => {
    const dir = makeRepo("app");
    git(dir, "remote", "add", "origin", "https://user:token123@github.com/petzada/app.git");
    const result = await ok(
      Effect.gen(function* () {
        const projects = yield* ProjectService;
        const project = yield* projects.addFolder(dir);
        const events = yield* (yield* EventStore).readFrom(0);
        return { project, events, list: yield* projects.list };
      }),
    );
    expect(result.project).toMatchObject({
      name: "app",
      path: dir,
      defaultBranch: "main",
      remoteUrl: "https://github.com/petzada/app.git",
      pinned: false,
      collapsed: false,
      permissionModeDefault: "auto",
    });
    expect(result.list).toEqual([result.project]);
    expect(result.events.map((event) => event.type)).toEqual(["project.added"]);
    expect(result.events[0]?.payload).toEqual({ project: result.project });
  });

  test("a git repo without a remote has no remoteUrl; master is found when there is no main", async () => {
    const dir = makeRepo("local-only", "master");
    const project = await ok(withProjects((projects) => projects.addFolder(dir)));
    expect(project.defaultBranch).toBe("master");
    expect(project.remoteUrl).toBeUndefined();
  });

  test("a plain folder is a project without git", async () => {
    const dir = freshDir("notes");
    const project = await ok(withProjects((projects) => projects.addFolder(dir)));
    expect(project.name).toBe("notes");
    expect(project.defaultBranch).toBeUndefined();
    expect(project.remoteUrl).toBeUndefined();
  });

  test("a file or a missing path fails with NotAFolder", async () => {
    const dir = freshDir("files");
    const file = join(dir, "a.txt");
    writeFileSync(file, "x");
    const exits = await Promise.all(
      [file, join(dir, "missing")].map((path) => run(withProjects((projects) => projects.addFolder(path)))),
    );
    expect(exits.map(failureTag)).toEqual(["NotAFolder", "NotAFolder"]);
  });

  test("adding the same folder twice returns the same project (case and slashes on Windows)", async () => {
    const dir = makeRepo("twice");
    const variants = [dir, `${dir}/`];
    if (process.platform === "win32") variants.push(dir.toUpperCase(), dir.replaceAll("\\", "/"));
    const result = await ok(
      Effect.gen(function* () {
        const projects = yield* ProjectService;
        const added = yield* Effect.forEach(variants, (path) => projects.addFolder(path));
        return { added, list: yield* projects.list, events: yield* (yield* EventStore).readFrom(0) };
      }),
    );
    expect(new Set(result.added.map((project) => project.id)).size).toBe(1);
    expect(result.list).toHaveLength(1);
    expect(result.events).toHaveLength(1);
  });
});

describe("project.update / project.remove", () => {
  test("update pins, collapses, renames and sets the permission mode; remove keeps the disk", async () => {
    const dir = makeRepo("editable");
    const result = await ok(
      Effect.gen(function* () {
        const projects = yield* ProjectService;
        const project = yield* projects.addFolder(dir);
        const updated = yield* projects.update({
          id: project.id,
          pinned: true,
          collapsed: true,
          name: "  Editável  ",
          permissionModeDefault: "bypass",
        });
        const reset = yield* projects.update({ id: project.id, name: "   " });
        yield* projects.remove(project.id);
        const missingUpdate = yield* Effect.flip(projects.update({ id: project.id, pinned: false }));
        const missingRemove = yield* Effect.flip(projects.remove(project.id));
        const types = (yield* (yield* EventStore).readFrom(0)).map((event) => event.type);
        return { updated, reset, list: yield* projects.list, missingUpdate, missingRemove, types };
      }),
    );
    expect(result.updated).toMatchObject({
      pinned: true,
      collapsed: true,
      name: "Editável",
      permissionModeDefault: "bypass",
    });
    expect(result.reset.name).toBe("editable");
    expect(result.list).toEqual([]);
    expect(result.missingUpdate._tag).toBe("NotFound");
    expect(result.missingRemove._tag).toBe("NotFound");
    expect(result.types).toEqual(["project.added", "project.updated", "project.updated", "project.removed"]);
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("# test\n");
  });

  test("the beforeRemove hook sees the project", async () => {
    const dir = freshDir("hooked");
    const seen: Array<string> = [];
    await ok(
      Effect.gen(function* () {
        const projects = yield* ProjectService;
        const project = yield* projects.addFolder(dir);
        yield* projects.remove(project.id);
      }),
      { beforeRemove: (project) => Effect.sync(() => seen.push(project.name)) },
    );
    expect(seen).toEqual(["hooked"]);
  });
});

describe("project.list order and the 7-day auto-collapse", () => {
  test("pinned first in pin order, then by activity; idle projects collapse once", async () => {
    const dirs = ["alpha", "beta", "gamma", "delta"].map(freshDir);
    const result = await ok(
      Effect.gen(function* () {
        const projects = yield* ProjectService;
        yield* TestClock.setTime(T0);
        const [alpha, beta, gamma, delta] = yield* Effect.forEach(dirs, (dir) => projects.addFolder(dir));
        if (!alpha || !beta || !gamma || !delta) throw new Error("missing project");
        yield* TestClock.setTime(T0 + DAY);
        yield* projects.update({ id: gamma.id, pinned: true });
        yield* TestClock.setTime(T0 + 2 * DAY);
        yield* projects.update({ id: alpha.id, pinned: true });
        yield* projects.recordActivity(delta.id, new Date(T0 + 3 * DAY).toISOString());
        yield* projects.recordActivity(beta.id, new Date(T0 + 4 * DAY).toISOString());
        const order = (yield* projects.list).map((project) => project.name);

        // 7 days after alpha/gamma's last activity (T0): they collapse; beta and delta do not yet.
        yield* TestClock.setTime(T0 + 7 * DAY);
        const atSeven = yield* projects.list;
        // The user expands alpha; much later it is still open, while beta and delta collapsed.
        yield* projects.update({ id: alpha.id, collapsed: false });
        yield* TestClock.setTime(T0 + 40 * DAY);
        const later = yield* projects.list;
        // New activity on alpha re-arms the rule.
        yield* projects.recordActivity(alpha.id);
        yield* TestClock.setTime(T0 + 47 * DAY);
        const afterActivity = yield* projects.list;
        const collapsed = (list: ReadonlyArray<{ name: string; collapsed: boolean }>) =>
          Object.fromEntries(list.map((project) => [project.name, project.collapsed]));
        return { order, atSeven: collapsed(atSeven), later: collapsed(later), afterActivity: collapsed(afterActivity) };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(result.order).toEqual(["gamma", "alpha", "beta", "delta"]);
    expect(result.atSeven).toEqual({ gamma: true, alpha: true, beta: false, delta: false });
    expect(result.later).toEqual({ gamma: true, alpha: false, beta: true, delta: true });
    expect(result.afterActivity.alpha).toBe(true);
  });
});

describe("project.detect", () => {
  test("lists repos under the roots, without the ones already added", async () => {
    const root = freshDir("scan");
    mkdirSync(join(root, "one", ".git"), { recursive: true });
    mkdirSync(join(root, "two", ".git"), { recursive: true });
    const found = await ok(
      Effect.gen(function* () {
        const projects = yield* ProjectService;
        yield* projects.addFolder(join(root, "one"));
        return yield* projects.detect({});
      }),
      { detectRoots: [root] },
    );
    expect(found).toEqual([{ path: join(root, "two"), name: "two" }]);
  });
});

describe("project.clone", () => {
  const makeBareRemote = () => {
    const source = makeRepo("source");
    for (let i = 0; i < 20; i++) writeFileSync(join(source, `file${i}.txt`), `content ${i}\n`.repeat(200));
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "files");
    const bare = join(freshDir("remotes"), "remote.git");
    git(base, "clone", "-q", "--bare", source, bare);
    return pathToFileURL(bare).href;
  };

  test("clones from a local bare remote, sends clone.progress and never stores the token", async () => {
    const remoteUrl = makeBareRemote();
    const parent = join(freshDir("clones"), "nested");
    const result = await ok(
      Effect.gen(function* () {
        const events = yield* ProjectEvents;
        const subscription = yield* events.subscribe;
        const projects = yield* ProjectService;
        const project = yield* projects.clone({ repo: "petzada/clone-me", parentDir: parent });
        const again = yield* projects.clone({ repo: "petzada/clone-me", parentDir: parent });
        const live = yield* PubSub.takeAll(subscription);
        return { project, again, live };
      }).pipe(Effect.scoped),
      { cloneUrl: () => remoteUrl, token: { env: { GH_TOKEN: SECRET } } },
    );
    expect(result.project).toMatchObject({ name: "clone-me", path: join(parent, "clone-me"), defaultBranch: "main" });
    expect(result.project.remoteUrl).toBe(remoteUrl);
    expect(result.again.id).toBe(result.project.id);
    const progress = result.live
      .filter((event) => event.type === "clone.progress")
      .map((event) => event.payload as CloneProgress);
    expect(progress[0]).toEqual({ repo: "petzada/clone-me", phase: "starting", percent: 0 });
    expect(progress.at(-1)).toEqual({ repo: "petzada/clone-me", phase: "done", percent: 100 });
    for (const event of progress) expect(event.percent).toBeGreaterThanOrEqual(0);
    // The bar never goes back.
    for (const [index, event] of progress.entries()) {
      expect(event.percent).toBeGreaterThanOrEqual(progress[index - 1]?.percent ?? 0);
    }
    expect(result.live.some((event) => event.type === "project.added" && event.seq !== null)).toBe(true);
    const config = readFileSync(join(parent, "clone-me", ".git", "config"), "utf8");
    expect(config).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  }, 60_000);

  test("without any token it fails with GitHubAuthMissing and clones nothing", async () => {
    const parent = freshDir("no-auth");
    const exit = await run(
      withProjects((projects) => projects.clone({ repo: "petzada/app", parentDir: parent })),
      { cloneUrl: () => "file:///nowhere", token: { env: {}, ghToken: async () => null } },
    );
    expect(failureTag(exit)).toBe("GitHubAuthMissing");
  });

  test("uses the token pasted in the keyring when env and gh have none", async () => {
    const parent = freshDir("keyring-auth");
    const exit = await run(
      withProjects((projects) => projects.clone({ repo: "petzada/app", parentDir: parent })),
      {
        cloneUrl: () => pathToFileURL(join(base, "missing-remote.git")).href,
        token: { env: {}, ghToken: async () => null, keyring: memoryTokenStore(SECRET) },
      },
    );
    // The token was found (no GitHubAuthMissing); the clone itself fails on the missing remote.
    expect(failureTag(exit)).toBe("GitError");
    expect(JSON.stringify(exit)).not.toContain(SECRET);
  }, 60_000);

  test("a failing clone is a GitError; an invalid repo name too", async () => {
    const parent = freshDir("broken");
    const options = {
      cloneUrl: () => pathToFileURL(join(base, "does-not-exist.git")).href,
      token: { env: { GITHUB_TOKEN: SECRET } },
    };
    const failed = await run(
      withProjects((projects) => projects.clone({ repo: "petzada/app", parentDir: parent })),
      options,
    );
    expect(failureTag(failed)).toBe("GitError");
    expect(JSON.stringify(failed)).not.toContain(SECRET);
    const invalid = await run(
      withProjects((projects) => projects.clone({ repo: "../evil", parentDir: parent })),
      options,
    );
    expect(failureTag(invalid)).toBe("GitError");
  }, 60_000);
  test("clones a file:// URL without the token; clone.progress carries the repo as sent", async () => {
    const remoteUrl = makeBareRemote();
    const parent = freshDir("url-clones");
    const result = await ok(
      Effect.gen(function* () {
        const subscription = yield* (yield* ProjectEvents).subscribe;
        const project = yield* (yield* ProjectService).clone({ repo: ` ${remoteUrl} `, parentDir: parent });
        return { project, live: yield* PubSub.takeAll(subscription) };
      }).pipe(Effect.scoped),
      { token: { env: { GH_TOKEN: SECRET } } },
    );
    expect(result.project).toMatchObject({ name: "remote", path: join(parent, "remote"), remoteUrl });
    const repos = new Set(
      result.live
        .filter((event) => event.type === "clone.progress")
        .map((event) => (event.payload as CloneProgress).repo),
    );
    expect([...repos]).toEqual([remoteUrl]);
    expect(readFileSync(join(parent, "remote", ".git", "config"), "utf8")).not.toContain(SECRET);
  }, 60_000);

  test("cancelClone kills git, removes the half-made folder and fails with Cancelled; meanwhile it is Busy", async () => {
    // A remote that accepts the connection and never answers: git waits until it is killed.
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    const repo = `http://127.0.0.1:${server.port}/slow/hanging.git`;
    const parent = freshDir("cancel");
    try {
      const result = await ok(
        Effect.gen(function* () {
          const projects = yield* ProjectService;
          const subscription = yield* (yield* ProjectEvents).subscribe;
          const fiber = yield* Effect.forkChild(Effect.exit(projects.clone({ repo, parentDir: parent })));
          // Wait for git to start.
          for (;;) {
            const event = yield* PubSub.take(subscription);
            if (event.type === "clone.progress") break;
          }
          yield* Effect.sleep("300 millis");
          const second = yield* Effect.exit(projects.clone({ repo, parentDir: parent }));
          const cancelled = yield* projects.cancelClone(repo);
          const exit = yield* Fiber.join(fiber);
          const again = yield* projects.cancelClone(repo);
          return { second, cancelled, exit, again };
        }).pipe(Effect.scoped),
      );
      expect(failureTag(result.second)).toBe("Busy");
      expect(result.cancelled).toBe(true);
      expect(failureTag(result.exit)).toBe("Cancelled");
      expect(result.again).toBe(false);
      expect(existsSync(join(parent, "hanging"))).toBe(false);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("interrupting the clone (client gone) stops git and cleans up too", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    const parent = freshDir("interrupt");
    try {
      await ok(
        Effect.gen(function* () {
          const projects = yield* ProjectService;
          const fiber = yield* Effect.forkChild(
            projects.clone({ repo: `http://127.0.0.1:${server.port}/x/gone.git`, parentDir: parent }),
          );
          yield* Effect.sleep("500 millis");
          yield* Fiber.interrupt(fiber);
          // The slot is free again.
          return yield* projects.cancelClone(`http://127.0.0.1:${server.port}/x/gone.git`);
        }),
      );
      expect(existsSync(join(parent, "gone"))).toBe(false);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("a destination with files is DestinationExists; an empty folder is used", async () => {
    const remoteUrl = makeBareRemote();
    const parent = freshDir("occupied");
    mkdirSync(join(parent, "remote"));
    writeFileSync(join(parent, "remote", "notes.txt"), "mine\n");
    const occupied = await run(withProjects((projects) => projects.clone({ repo: remoteUrl, parentDir: parent })));
    expect(failureTag(occupied)).toBe("DestinationExists");
    expect(readdirSync(join(parent, "remote"))).toEqual(["notes.txt"]);

    const emptyParent = freshDir("empty-dest");
    mkdirSync(join(emptyParent, "remote"));
    const project = await ok(withProjects((projects) => projects.clone({ repo: remoteUrl, parentDir: emptyParent })));
    expect(project.path).toBe(join(emptyParent, "remote"));
  }, 60_000);

  test("an unreachable host is a NetworkError", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const port = server.port;
    server.stop(true);
    const parent = freshDir("offline");
    const exit = await run(
      withProjects((projects) => projects.clone({ repo: `http://127.0.0.1:${port}/a/offline.git`, parentDir: parent })),
    );
    expect(failureTag(exit)).toBe("NetworkError");
    expect(existsSync(join(parent, "offline"))).toBe(false);
  }, 60_000);

  test("the token never reaches the logs, even when git fails", async () => {
    const parent = freshDir("logs");
    const { exit, lines } = await runCapturingLogs(
      withProjects((projects) => projects.clone({ repo: "petzada/app", parentDir: parent })).pipe(
        Effect.provide(
          layer({
            env: testEnv,
            cloneUrl: () => pathToFileURL(join(base, "missing-for-logs.git")).href,
            token: { env: { GH_TOKEN: SECRET } },
          }).pipe(Layer.provideMerge(layerServices), Layer.provideMerge(Sqlite.layerMemory)),
        ),
      ),
    );
    expect(failureTag(exit)).toBe("GitError");
    const basic = Buffer.from(`x-access-token:${SECRET}`).toString("base64");
    expect(lines.some((line) => line.includes("project.clone.failed"))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain(basic);
    }
    expect(JSON.stringify(exit)).not.toContain(basic);
  }, 60_000);
});

describe("project.defaults", () => {
  test("the clone folder and the detect roots the dialogs start from", async () => {
    const defaults = await ok(
      withProjects((projects) => projects.defaults),
      { defaultCloneDir: "D:\\code", detectRoots: ["D:\\a", "D:\\b"] },
    );
    expect(defaults).toEqual({ cloneDir: "D:\\code", detectRoots: ["D:\\a", "D:\\b"] });
  });
  test("the Ajustes clone folder wins, and the default roots follow it", async () => {
    const settings = {
      current: () => ({ ...SettingsService.DEFAULT_SETTINGS, cloneDir: "E:\\repos" }),
    } as unknown as SettingsService.SettingsShape;
    const exit = await Effect.runPromiseExit(
      withProjects((projects) => projects.defaults).pipe(
        Effect.provide(
          layer({ env: testEnv, defaultCloneDir: "D:\\code" }).pipe(
            Layer.provideMerge(layerServices),
            Layer.provideMerge(Sqlite.layerMemory),
            Layer.provide(Layer.succeed(SettingsService.SettingsService, settings)),
          ),
        ),
        Effect.provideService(References.MinimumLogLevel, "Error"),
      ),
    );
    if (Exit.isFailure(exit)) throw new Error(String(exit.cause));
    expect(exit.value.cloneDir).toBe("E:\\repos");
    expect(exit.value.detectRoots.at(-1)).toBe("E:\\repos");
  });
});
