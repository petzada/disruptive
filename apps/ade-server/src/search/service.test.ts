/**
 * `search.query` against a real SQLite database and real folders: projects, threads and messages of
 * the projections, and files of the active project through `workspace.searchFiles` (git fallback).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AdeSearchHit, WorkspaceEntry } from "@disruptive/contracts";
import { NotFound } from "@disruptive/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { layerServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { gitEnv } from "../project/git.ts";
import * as ProjectServiceModule from "../project/ProjectService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import * as ThreadServiceModule from "../thread/ThreadService.ts";
import * as WorkspaceSearchModule from "../workspace/WorkspaceSearch.ts";
import { WorkspaceSearch } from "../workspace/WorkspaceSearch.ts";
import {
  balance,
  clampSearchLimit,
  isSafeRelativePath,
  layer,
  likePattern,
  normalizeQuery,
  SearchService,
  snippetOf,
} from "./service.ts";

let base: string;
beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-global-search-test-")));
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
};

let counter = 0;
const makeRepo = (name: string, files: ReadonlyArray<string>) => {
  const repo = join(base, `${++counter}`, name);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  for (const file of files) {
    const full = join(repo, ...file.split("/"));
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, "x\n");
  }
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
};

const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Busca") }));
const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(References.MinimumLogLevel, "Error"));

interface Harness {
  run<A, E>(effect: Effect.Effect<A, E, SearchService | ProjectService | SqlClient.SqlClient>): Promise<A>;
  dispose(): Promise<void>;
}
const harnesses: Harness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
});

const build = async (workspace: Layer.Layer<WorkspaceSearch, never, never> | undefined): Promise<Harness> => {
  const workspaceLayer =
    workspace ??
    WorkspaceSearchModule.layer({ env: testEnv, engine: "git" }).pipe(
      Layer.provideMerge(
        ThreadServiceModule.layer({ env: testEnv, worktreesDir: join(base, "worktrees"), titleTimeoutMs: 2000 }),
      ),
      Layer.provide(fakeTitles),
    );
  const services = layer.pipe(
    Layer.provideMerge(workspaceLayer),
    Layer.provideMerge(ProjectServiceModule.layer({ env: testEnv })),
    Layer.provideMerge(layerServices),
    Layer.provideMerge(Sqlite.layerMemory),
  );
  const scope = Effect.runSync(Scope.make());
  const context = await Effect.runPromise(quiet(Layer.buildWithScope(services, scope)));
  const harness: Harness = {
    run: (effect) => Effect.runPromise(quiet(effect.pipe(Effect.provide(context)))),
    dispose: () => Effect.runPromise(quiet(Scope.close(scope, Exit.void))),
  };
  harnesses.push(harness);
  return harness;
};

const query = (input: Parameters<Context.Service.Shape<typeof SearchService>["query"]>[0]) =>
  Effect.gen(function* () {
    return yield* (yield* SearchService).query(input);
  });

const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

/** Inserts a thread and its messages straight into the projections. */
const seedThread = (projectId: string, id: string, title: string, minute: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO threads (id, project_id, title, slug, workspace, model, created_at, updated_at)
      VALUES (${id}, ${projectId}, ${title}, ${id}, ${JSON.stringify({ kind: "folder", path: "x" })}, 'default', ${at(minute)}, ${at(minute)})
    `;
  });
const seedMessage = (threadId: string, id: string, role: string, parts: unknown, minute: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO messages (id, thread_id, role, parts, created_at)
      VALUES (${id}, ${threadId}, ${role}, ${JSON.stringify(parts)}, ${at(minute)})
    `;
  });

const T = 60_000;

describe("search.query", () => {
  test(
    "finds projects, threads, messages and files of the active project, grouped by kind",
    async () => {
      const checkout = makeRepo("checkout-app", ["src/checkout/fatura.ts", "README.md"]);
      const billing = makeRepo("billing-app", ["src/fatura-alheia.ts"]);
      const h = await build(undefined);
      const { a, b } = await h.run(
        Effect.gen(function* () {
          const projects = yield* ProjectService;
          return { a: yield* projects.addFolder(checkout), b: yield* projects.addFolder(billing) };
        }),
      );
      await h.run(
        Effect.gen(function* () {
          yield* seedThread(a.id, "t1", "Corrigir fatura duplicada", 1);
          yield* seedThread(b.id, "t2", "Outra coisa", 2);
          yield* seedMessage("t1", "m1", "user", [{ type: "text", text: "A fatura de março saiu duplicada" }], 3);
          yield* seedMessage("t2", "m2", "assistant", [{ type: "text", text: "Revisei a fatura" }], 4);
          // Tool calls, thinking and system lines are never searched.
          yield* seedMessage("t2", "m3", "assistant", [{ type: "thinking", text: "fatura secreta" }], 5);
          yield* seedMessage("t2", "m4", "system", [{ type: "text", text: "fatura do sistema" }], 6);
          yield* seedMessage(
            "t2",
            "m5",
            "assistant",
            [{ type: "tool-call", callId: "c", name: "fatura", input: { fatura: 1 } }],
            7,
          );
        }),
      );

      const { items } = await h.run(query({ query: "fatura", activeProjectId: a.id }));
      expect(items.map((item) => item.kind)).toEqual(["threads", "messages", "messages", "files"]);
      expect(items[0]).toMatchObject({ id: "t1", title: "Corrigir fatura duplicada", projectId: a.id, threadId: "t1" });
      expect(items.filter((item) => item.kind === "messages").map((item) => item.id)).toEqual(["m2", "m1"]);
      expect(items.find((item) => item.id === "m1")).toMatchObject({
        threadId: "t1",
        projectId: a.id,
        title: "Corrigir fatura duplicada",
        snippet: "A fatura de março saiu duplicada",
      });
      const fileHits = items.filter((item) => item.kind === "files");
      expect(fileHits).toEqual([
        {
          kind: "files",
          id: "src/checkout/fatura.ts",
          title: "fatura.ts",
          subtitle: "src/checkout",
          path: "src/checkout/fatura.ts",
          projectId: a.id,
        },
      ]);
      // Nothing of the other project's folder, and no absolute path anywhere.
      const raw = JSON.stringify(items);
      expect(raw).not.toContain("fatura-alheia");
      expect(raw).not.toContain(checkout.replaceAll("\\", "\\\\"));
      expect(raw).not.toContain(billing.replaceAll("\\", "\\\\"));

      const projects = await h.run(query({ query: "app", kinds: ["projects"] }));
      expect(projects.items.map((item) => item.id).sort()).toEqual([a.id, b.id].sort());
      expect(projects.items.every((item) => item.kind === "projects" && item.projectId === item.id)).toBe(true);

      // Files of the other project only when it is the active one.
      const other = await h.run(query({ query: "fatura", kinds: ["files"], activeProjectId: b.id }));
      expect(other.items.map((item) => item.path)).toEqual(["src/fatura-alheia.ts"]);
      // No active project (or an unknown one): no files, and no error.
      expect((await h.run(query({ query: "fatura", kinds: ["files"] }))).items).toEqual([]);
      expect((await h.run(query({ query: "fatura", kinds: ["files"], activeProjectId: "nope" }))).items).toEqual([]);
    },
    T,
  );

  test(
    "% and _ are literal; blank queries return nothing; at most 10 per kind and the limit in total",
    async () => {
      const repo = makeRepo("limits", ["a.txt"]);
      const h = await build(undefined);
      const project = await h.run(
        Effect.gen(function* () {
          return yield* (yield* ProjectService).addFolder(repo);
        }),
      );
      await h.run(
        Effect.gen(function* () {
          for (let i = 0; i < 15; i++) {
            yield* seedThread(project.id, `lt${i}`, `Lote ${i}`, i);
            yield* seedMessage(`lt${i}`, `lm${i}`, "user", [{ type: "text", text: `lote mensagem ${i}` }], i);
          }
          yield* seedThread(project.id, "p1", "Desconto 100% aplicado", 20);
          yield* seedThread(project.id, "p2", "Desconto 1000 aplicado", 21);
          yield* seedThread(project.id, "u1", "nome_final", 22);
          yield* seedThread(project.id, "u2", "nomeXfinal", 23);
          yield* seedThread(project.id, "e1", "aviso! importante", 24);
        }),
      );
      const ids = (items: ReadonlyArray<AdeSearchHit>) => items.map((item) => item.id);
      expect(ids((await h.run(query({ query: "100%", kinds: ["threads"] }))).items)).toEqual(["p1"]);
      expect(ids((await h.run(query({ query: "nome_final", kinds: ["threads"] }))).items)).toEqual(["u1"]);
      expect(ids((await h.run(query({ query: "o!", kinds: ["threads"] }))).items)).toEqual(["e1"]);
      expect((await h.run(query({ query: "   " }))).items).toEqual([]);
      expect((await h.run(query({ query: "" }))).items).toEqual([]);

      const all = (await h.run(query({ query: "lote", limit: 50 }))).items;
      expect(all.filter((item) => item.kind === "threads")).toHaveLength(10);
      expect(all.filter((item) => item.kind === "messages")).toHaveLength(10);
      expect(all).toHaveLength(20);
      const three = (await h.run(query({ query: "lote", limit: 3 }))).items;
      expect(three.map((item) => item.kind)).toEqual(["threads", "threads", "messages"]);
      expect((await h.run(query({ query: "lote", limit: 500 }))).items).toHaveLength(20);
      expect((await h.run(query({ query: "lote" }))).items).toHaveLength(20);
    },
    T,
  );

  test(
    "files: paths that are absolute or climb out of the project never go out",
    async () => {
      const entries: ReadonlyArray<WorkspaceEntry> = [
        { path: "../segredo.txt", kind: "file" },
        { path: "src/../../fora.txt", kind: "file" },
        { path: "/etc/passwd", kind: "file" },
        { path: "C:/Users/fora.txt", kind: "file" },
        { path: "src\\fora.txt", kind: "file" },
        { path: "src", kind: "dir" },
        { path: "src/dentro.txt", kind: "file" },
      ];
      const seen: Array<string | undefined> = [];
      const fake = Layer.succeed(
        WorkspaceSearch,
        WorkspaceSearch.of({
          search: (input) => {
            seen.push(input.projectId);
            return input.projectId === "p" ? Effect.succeed(entries) : Effect.fail(new NotFound());
          },
          release: () => Effect.void,
          indexes: Effect.succeed([]),
        }),
      );
      const h = await build(fake);
      const { items } = await h.run(query({ query: "txt", kinds: ["files"], activeProjectId: "p" }));
      expect(items.map((item) => item.path)).toEqual(["src/dentro.txt"]);
      expect(seen).toEqual(["p"]);
      expect((await h.run(query({ query: "txt", kinds: ["files"], activeProjectId: "q" }))).items).toEqual([]);
    },
    T,
  );
});

describe("helpers", () => {
  test("LIKE escape, limit, query normalization and snippet", () => {
    expect(likePattern("a%b_c!d")).toBe("%a!%b!_c!!d%");
    expect(clampSearchLimit(undefined)).toBe(20);
    expect(clampSearchLimit(0)).toBe(1);
    expect(clampSearchLimit(99)).toBe(50);
    expect(clampSearchLimit(Number.NaN)).toBe(20);
    expect(normalizeQuery(`  ${"a".repeat(130)}  `)).toHaveLength(120);
    const text = `${"inicio ".repeat(20)}<img src=x> agulha ${"fim ".repeat(60)}`;
    const snippet = snippetOf(text, "AGULHA");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet).toContain("<img src=x> agulha");
    expect(snippetOf("curto agulha", "agulha")).toBe("curto agulha");
    expect(isSafeRelativePath("src/a.ts")).toBe(true);
    for (const bad of ["", "../a", "a/../../b", "/a", "C:/a", "a\\b", "./a", "a//b"])
      expect(isSafeRelativePath(bad)).toBe(false);
    const hit = (kind: AdeSearchHit["kind"], id: string): AdeSearchHit => ({ kind, id, title: id });
    expect(
      balance(
        new Map([
          ["files", [hit("files", "f1"), hit("files", "f2")]],
          ["projects", [hit("projects", "p1")]],
        ]),
        2,
      ).map((item) => item.id),
    ).toEqual(["p1", "f1"]);
  });
});
