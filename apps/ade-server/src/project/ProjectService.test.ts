import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { CloneProgress } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";

import { memoryTokenStore } from "../github/keyring.ts";
import { EventStore } from "../persistence/EventStore.ts";
import { layerServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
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
});
