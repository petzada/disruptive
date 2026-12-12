/**
 * `workspace.searchFiles` against real folders: a repository added as a project and a thread in its own
 * worktree, with fff and with the git fallback. No network, no model.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Thread, WorkspaceEntry } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Scope from "effect/Scope";

import { layerServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { gitEnv } from "../project/git.ts";
import * as ProjectServiceModule from "../project/ProjectService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import * as ThreadServiceModule from "../thread/ThreadService.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { fffModuleDirs } from "./fffEngine.ts";
import { rankEntries, scoreEntry, walkFiles, withFolders } from "./searchIndex.ts";
import { clampLimit, layer, WorkspaceSearch, type WorkspaceSearchOptions } from "./WorkspaceSearch.ts";

let base: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-search-test-")));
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

const write = (root: string, path: string, content = "x\n") => {
  const full = join(root, ...path.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
};

/** A repository with sources, a `.gitignore` (`*.log`, `build/`), ignored files and many filler files. */
const makeRepo = (fillers = 0) => {
  const repo = freshDir("app");
  git(repo, "init", "-q", "-b", "main");
  write(repo, ".gitignore", "*.log\nbuild/\n");
  write(repo, "README.md");
  write(repo, "src/checkout/tax.ts");
  write(repo, "src/checkout/shipping.ts");
  write(repo, "src/app.ts");
  write(repo, "docs/adr/0003-stack.md");
  for (let i = 0; i < fillers; i++) write(repo, `pkg/mod${i % 20}/file${i}.ts`);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  // Ignored by `.gitignore`: never in a result.
  write(repo, "debug.log");
  write(repo, "build/taxes-bundle.js");
  return repo;
};

const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Busca") }));

const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(References.MinimumLogLevel, "Error"));

interface Harness {
  readonly search: Context.Service.Shape<typeof WorkspaceSearch>;
  readonly projectId: string;
  readonly thread: Thread;
  readonly cwd: string;
  run<A, E>(effect: Effect.Effect<A, E, WorkspaceSearch | ThreadService>): Promise<A>;
  exit<A, E>(effect: Effect.Effect<A, E, WorkspaceSearch>): Promise<Exit.Exit<A, E>>;
  dispose(): Promise<void>;
}

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
});

const makeHarness = async (options: WorkspaceSearchOptions = {}, fillers = 0): Promise<Harness> => {
  const repo = makeRepo(fillers);
  const services = layer({ env: testEnv, ...options }).pipe(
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
  const { projectId, thread } = await run(
    Effect.gen(function* () {
      const added = yield* (yield* ProjectService).addFolder(repo);
      const created = yield* (yield* ThreadService).create({ projectId: added.id, text: "Busca" });
      return { projectId: added.id, thread: created };
    }),
  );
  const harness: Harness = {
    search: Context.get(context, WorkspaceSearch),
    projectId,
    thread,
    cwd: thread.workspace.path,
    run,
    exit,
    dispose: () => Effect.runPromise(quiet(Scope.close(scope, Exit.void))),
  };
  harnesses.push(harness);
  return harness;
};

const paths = (entries: ReadonlyArray<WorkspaceEntry>) => entries.map((entry) => entry.path);

const T = 60_000;

for (const engine of ["fff", "git"] as const) {
  const options: WorkspaceSearchOptions = engine === "git" ? { engine: "git" } : {};

  describe(`workspace.searchFiles (${engine})`, () => {
    test(
      "finds files and folders of the thread's worktree, best first, without what .gitignore ignores",
      async () => {
        const h = await makeHarness(options);
        const tax = await h.run(h.search.search({ threadId: h.thread.id, query: "tax" }));
        expect(tax[0]).toEqual({ path: "src/checkout/tax.ts", kind: "file" });
        expect(paths(tax)).not.toContain("build/taxes-bundle.js");

        const folder = await h.run(h.search.search({ threadId: h.thread.id, query: "checkout" }));
        expect(folder).toContainEqual({ path: "src/checkout", kind: "dir" });

        const all = paths(await h.run(h.search.search({ threadId: h.thread.id, query: "" })));
        expect(all).toContain("README.md");
        expect(all).not.toContain("debug.log");
        expect(all.some((path) => path.startsWith("build"))).toBe(false);
        expect(all).not.toContain("");
        expect(all.every((path) => !path.includes("\\") && !path.endsWith("/"))).toBe(true);
        const [index] = await h.run(h.search.indexes);
        expect(index?.engine).toBe(engine);
      },
      T,
    );

    test(
      "respects the limit (at most 50) and searches the project folder before the thread exists",
      async () => {
        const h = await makeHarness(options, 120);
        const three = await h.run(h.search.search({ threadId: h.thread.id, query: "file", limit: 3 }));
        expect(three).toHaveLength(3);
        const many = await h.run(h.search.search({ threadId: h.thread.id, query: "file", limit: 500 }));
        expect(many).toHaveLength(50);
        const fromProject = await h.run(h.search.search({ projectId: h.projectId, query: "shipping" }));
        expect(fromProject[0]?.path).toBe("src/checkout/shipping.ts");
      },
      T,
    );

    test(
      "NotFound without a thread or project; archiving the thread releases its index",
      async () => {
        const h = await makeHarness(options);
        const missing = await h.exit(h.search.search({ threadId: "nope", query: "a" }));
        expect(Exit.isFailure(missing)).toBe(true);
        const nothing = await h.exit(h.search.search({ query: "a" }));
        expect(Exit.isFailure(nothing)).toBe(true);

        await h.run(h.search.search({ threadId: h.thread.id, query: "app" }));
        expect(await h.run(h.search.indexes)).toHaveLength(1);
        await h.run(h.search.release(h.thread.id));
        expect(await h.run(h.search.indexes)).toHaveLength(0);
      },
      T,
    );
  });
}

describe("workspace.searchFiles: index lifecycle and fallback", () => {
  test(
    "an fff that does not load falls back to git ls-files",
    async () => {
      const h = await makeHarness({
        loadFff: () => {
          throw new Error("fff native library not found");
        },
      });
      const found = await h.run(h.search.search({ threadId: h.thread.id, query: "tax" }));
      expect(found[0]?.path).toBe("src/checkout/tax.ts");
      const [index] = await h.run(h.search.indexes);
      expect(index?.engine).toBe("git");
    },
    T,
  );

  test(
    "indexes are reused per root and capped, the least recently used going first",
    async () => {
      const h = await makeHarness({ engine: "git", maxIndexes: 1 });
      await h.run(h.search.search({ threadId: h.thread.id, query: "a" }));
      await h.run(h.search.search({ threadId: h.thread.id, query: "b" }));
      expect(await h.run(h.search.indexes)).toHaveLength(1);
      await h.run(h.search.search({ projectId: h.projectId, query: "a" }));
      const roots = await h.run(h.search.indexes);
      expect(roots).toHaveLength(1);
      expect(roots[0]?.root).not.toBe(h.cwd);
    },
    T,
  );
});

describe("fallback ranking", () => {
  const entries = withFolders([
    "README.md",
    "src/checkout/tax.ts",
    "src/checkout/taxonomy-notes.md",
    "src/app.ts",
    "docs/adr/0003-stack.md",
  ]);

  test("folders come from the file paths", () => {
    expect(entries).toContainEqual({ path: "src", kind: "dir" });
    expect(entries).toContainEqual({ path: "src/checkout", kind: "dir" });
    expect(entries).toContainEqual({ path: "docs/adr", kind: "dir" });
  });

  test("the name matters more than the path; every term must match", () => {
    expect(paths(rankEntries(entries, "tax", 10))[0]).toBe("src/checkout/tax.ts");
    expect(paths(rankEntries(entries, "adr stack", 10))).toEqual(["docs/adr/0003-stack.md"]);
    expect(scoreEntry("src/app.ts", "zzz")).toBe(-1);
    // Subsequence across segments ("srcchk" → src/checkout).
    expect(paths(rankEntries(entries, "srcchk", 10))).toContain("src/checkout");
    expect(rankEntries(entries, "", 2)).toHaveLength(2);
  });

  test("walking a folder skips .git and node_modules", async () => {
    const dir = freshDir("plain");
    write(dir, "a.txt");
    write(dir, "sub/b.txt");
    write(dir, "node_modules/x/index.js");
    write(dir, ".git/HEAD");
    expect((await walkFiles(dir)).sort()).toEqual(["a.txt", "sub/b.txt"]);
  });

  test("limit is between 1 and 50", () => {
    expect(clampLimit(undefined)).toBe(50);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(7.6)).toBe(7);
    expect(clampLimit(999)).toBe(50);
    expect(clampLimit(Number.NaN)).toBe(50);
  });

  test("the compiled sidecar looks for fff beside itself first, after the env override", () => {
    const dirs = fffModuleDirs({ DISRUPTIVE_FFF_MODULES: "C:/custom" });
    expect(dirs[0]).toBe("C:/custom");
    expect(dirs[1]?.replaceAll("\\", "/").endsWith("/node_modules")).toBe(true);
  });
});
