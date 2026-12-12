/**
 * `files.*` against a real repository: a clone added as a project and a thread in its own worktree.
 * No network, no model.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AdeEvent, Thread } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as Scope from "effect/Scope";

import * as DiffServiceModule from "../diff/DiffService.ts";
import { layerServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { gitEnv } from "../project/git.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import * as ProjectServiceModule from "../project/ProjectService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import * as ThreadServiceModule from "../thread/ThreadService.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { FilesService, type FilesServiceOptions, layer } from "./FilesService.ts";
import { decodeText, detectEol, encodeText } from "./fileIo.ts";
import { checkRelative } from "./paths.ts";

let base: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-files-test-")));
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

/** A repository with folders, files, a `.gitignore` (`*.log`, `build/`) and its first commit. */
const makeProject = () => {
  const project = freshDir("app");
  git(project, "init", "-q", "-b", "main");
  mkdirSync(join(project, "src", "lib"), { recursive: true });
  writeFileSync(join(project, "README.md"), "# app\n");
  writeFileSync(join(project, "b10.txt"), "10\n");
  writeFileSync(join(project, "b9.txt"), "9\n");
  writeFileSync(join(project, "src", "app.ts"), "export const a = 1;\r\nexport const b = 2;\r\n");
  writeFileSync(join(project, "src", "lib", "util.ts"), "export {};\n");
  writeFileSync(join(project, ".gitignore"), "*.log\nbuild/\n");
  git(project, "add", ".");
  git(project, "commit", "-q", "-m", "init");
  return project;
};

const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Files") }));

interface Harness {
  readonly files: Context.Service.Shape<typeof FilesService>;
  readonly thread: Thread;
  readonly cwd: string;
  readonly events: AdeEvent[];
  run<A, E>(effect: Effect.Effect<A, E, FilesService>): Promise<A>;
  failure<A, E>(effect: Effect.Effect<A, E, FilesService>): Promise<string>;
  dispose(): Promise<void>;
}

const harnesses: Array<Harness> = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
});

const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(References.MinimumLogLevel, "Error"));

const failureTag = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success";
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  return reason && reason._tag === "Fail" ? (reason.error as { _tag: string })._tag : "defect";
};

const makeHarness = async (options: FilesServiceOptions = {}): Promise<Harness> => {
  const project = makeProject();
  const services = layer({ env: testEnv, ...options }).pipe(
    Layer.provideMerge(DiffServiceModule.layer({ env: testEnv, debounceMs: 100 })),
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
  const failure = async <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    failureTag(await Effect.runPromise(quiet(Effect.exit(effect.pipe(Effect.provide(context as Context.Context<R>))))));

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
      return yield* (yield* ThreadService).create({ projectId: added.id, text: "Mexe nos arquivos" });
    }),
  );
  if (thread.workspace.kind !== "worktree") throw new Error("expected a worktree");
  const harness: Harness = {
    files: Context.get(context, FilesService),
    thread,
    cwd: thread.workspace.path,
    events,
    run,
    failure,
    dispose: async () => {
      await Effect.runPromise(quiet(Scope.close(scope, Exit.void)));
      await Effect.runPromise(Fiber.interrupt(reader));
      await Effect.runPromise(Scope.close(subscriptionScope, Exit.void));
    },
  };
  harnesses.push(harness);
  return harness;
};

const T = 60_000;

describe("fileIo", () => {
  test("decodes UTF-8, UTF-8 with BOM, UTF-16 and Latin-1, and spots binaries", () => {
    expect(decodeText(Buffer.from("olá\n", "utf8"))).toEqual({
      kind: "text",
      content: "olá\n",
      encoding: "utf-8",
      eol: "lf",
    });
    const bom = decodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]));
    expect(bom).toEqual({ kind: "text", content: "a\r\n", encoding: "utf-8-bom", eol: "crlf" });
    expect(decodeText(encodeText("ação", "utf-16le"))).toMatchObject({ content: "ação", encoding: "utf-16le" });
    expect(decodeText(encodeText("ação", "utf-16be"))).toMatchObject({ content: "ação", encoding: "utf-16be" });
    expect(decodeText(Buffer.from([0x61, 0xe7, 0xe3, 0x6f]))).toMatchObject({ content: "ação", encoding: "latin1" });
    expect(decodeText(Buffer.from([0x50, 0x4e, 0x47, 0x00, 0x01]))).toEqual({ kind: "binary" });
  });

  test("round-trips every encoding and counts line endings", () => {
    for (const encoding of ["utf-8", "utf-8-bom", "utf-16le", "utf-16be", "latin1"] as const) {
      const decoded = decodeText(encodeText("x = ç\n", encoding));
      expect(decoded).toMatchObject({ kind: "text", content: "x = ç\n", encoding });
    }
    expect(detectEol("a\r\nb\r\nc\n")).toBe("crlf");
    expect(detectEol("a\nb\r\n")).toBe("lf");
    expect(detectEol("sem quebra")).toBe("lf");
  });
});

describe("paths", () => {
  test("refuses absolute paths, .., .git, NUL and alternate streams", () => {
    for (const path of [
      "",
      "../fora.txt",
      "src/../../fora.txt",
      "/etc/passwd",
      "C:/Windows/win.ini",
      "C:\\Windows\\win.ini",
      "\\\\server\\share\\x",
      ".git/config",
      "src/.GIT/config",
      "a\0b",
      "arquivo.txt:stream",
    ]) {
      expect(() => checkRelative(path)).toThrow();
    }
    expect(checkRelative("./src\\app.ts")).toBe("src/app.ts");
    expect(checkRelative("", { allowRoot: true })).toBe("");
  });
});

describe("files.tree", () => {
  test(
    "lists one folder, folders first, hiding .git, node_modules and what .gitignore ignores",
    async () => {
      const h = await makeHarness();
      mkdirSync(join(h.cwd, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(h.cwd, "node_modules", "pkg", "index.js"), "");
      mkdirSync(join(h.cwd, "build"));
      writeFileSync(join(h.cwd, "debug.log"), "x");

      const root = await h.run(h.files.tree({ threadId: h.thread.id }));
      expect(root.dir).toBe("");
      expect(root.entries.map((entry) => `${entry.kind}:${entry.path}`)).toEqual([
        "dir:src",
        "file:.gitignore",
        "file:b9.txt",
        "file:b10.txt",
        "file:README.md",
      ]);

      const all = await h.run(h.files.tree({ threadId: h.thread.id, showIgnored: true }));
      const ignored = all.entries.filter((entry) => entry.ignored === true).map((entry) => entry.path);
      expect(ignored.sort()).toEqual(["build", "debug.log", "node_modules"]);
      expect(all.entries.some((entry) => entry.name === ".git")).toBe(false);

      // Lazy: one folder at a time, and everything under an ignored folder is ignored.
      const src = await h.run(h.files.tree({ threadId: h.thread.id, dir: "src" }));
      expect(src.entries.map((entry) => entry.path)).toEqual(["src/lib", "src/app.ts"]);
      const inside = await h.run(h.files.tree({ threadId: h.thread.id, dir: "node_modules", showIgnored: true }));
      expect(inside.entries).toEqual([{ name: "pkg", path: "node_modules/pkg", kind: "dir", ignored: true }]);
      const hidden = await h.run(h.files.tree({ threadId: h.thread.id, dir: "node_modules" }));
      expect(hidden.entries).toEqual([]);

      expect(await h.failure(h.files.tree({ threadId: h.thread.id, dir: "README.md" }))).toBe("InvalidPath");
      expect(await h.failure(h.files.tree({ threadId: h.thread.id, dir: "nada" }))).toBe("NotFound");
      expect(await h.failure(h.files.tree({ threadId: h.thread.id, dir: ".git" }))).toBe("InvalidPath");
      expect(await h.failure(h.files.tree({ threadId: "nenhuma" }))).toBe("NotFound");
    },
    T,
  );
});

describe("files.read", () => {
  test(
    "brings text with its encoding and line ending; binary and large files without content",
    async () => {
      const h = await makeHarness({ maxReadBytes: 1024 });
      const app = await h.run(h.files.read({ threadId: h.thread.id, path: "src/app.ts" }));
      expect(app).toMatchObject({
        path: "src/app.ts",
        kind: "text",
        content: "export const a = 1;\r\nexport const b = 2;\r\n",
        encoding: "utf-8",
        eol: "crlf",
      });
      expect(app.mtime).toBeGreaterThan(0);

      writeFileSync(join(h.cwd, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01]));
      const binary = await h.run(h.files.read({ threadId: h.thread.id, path: "logo.png" }));
      expect(binary).toEqual({ path: "logo.png", kind: "binary", size: 7, mtime: binary.mtime });

      writeFileSync(join(h.cwd, "big.json"), "x".repeat(2048));
      const big = await h.run(h.files.read({ threadId: h.thread.id, path: "big.json" }));
      expect(big.kind).toBe("tooLarge");
      expect(big.size).toBe(2048);
      expect(big.content).toBeUndefined();

      expect(await h.failure(h.files.read({ threadId: h.thread.id, path: "nada.txt" }))).toBe("NotFound");
      expect(await h.failure(h.files.read({ threadId: h.thread.id, path: "src" }))).toBe("InvalidPath");
    },
    T,
  );

  test(
    "refuses traversal, .git and links that leave the worktree",
    async () => {
      const h = await makeHarness();
      const outside = freshDir("fora");
      writeFileSync(join(outside, "segredo.txt"), "segredo\n");
      for (const path of ["../segredo.txt", join(outside, "segredo.txt"), ".git/HEAD", "src/../../x"]) {
        expect(await h.failure(h.files.read({ threadId: h.thread.id, path }))).toBe("InvalidPath");
      }
      // A junction (Windows) or a symbolic link to a folder outside: neither read, list nor write.
      symlinkSync(outside, join(h.cwd, "atalho"), process.platform === "win32" ? "junction" : "dir");
      expect(await h.failure(h.files.read({ threadId: h.thread.id, path: "atalho/segredo.txt" }))).toBe("InvalidPath");
      expect(await h.failure(h.files.tree({ threadId: h.thread.id, dir: "atalho" }))).toBe("InvalidPath");
      expect(await h.failure(h.files.write({ threadId: h.thread.id, path: "atalho/novo.txt", content: "x" }))).toBe(
        "InvalidPath",
      );
      expect(existsSync(join(outside, "novo.txt"))).toBe(false);
      // A file link to outside (needs privileges on Windows; skipped when it cannot be made).
      let fileLink = true;
      try {
        symlinkSync(join(outside, "segredo.txt"), join(h.cwd, "link.txt"), "file");
      } catch {
        fileLink = false;
      }
      if (fileLink) {
        expect(await h.failure(h.files.read({ threadId: h.thread.id, path: "link.txt" }))).toBe("InvalidPath");
        expect(await h.failure(h.files.write({ threadId: h.thread.id, path: "link.txt", content: "pwned" }))).toBe(
          "InvalidPath",
        );
        expect(readFileSync(join(outside, "segredo.txt"), "utf8")).toBe("segredo\n");
      }
    },
    T,
  );
});

describe("files.write", () => {
  test(
    "saves atomically in the file's encoding, leaves no temporary file and emits git.changed",
    async () => {
      const h = await makeHarness();
      writeFileSync(join(h.cwd, "bom.txt"), Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]));
      const before = await h.run(h.files.read({ threadId: h.thread.id, path: "bom.txt" }));
      const result = await h.run(
        h.files.write({ threadId: h.thread.id, path: "bom.txt", content: "ação\n", expectedMtime: before.mtime }),
      );
      const bytes = readFileSync(join(h.cwd, "bom.txt"));
      expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(bytes.subarray(3).toString("utf8")).toBe("ação\n");
      expect(result.size).toBe(bytes.length);
      expect(readdirSync(h.cwd).some((name) => name.endsWith(".dsr-tmp"))).toBe(false);

      // A new file in an existing folder.
      await h.run(h.files.write({ threadId: h.thread.id, path: "src/novo.ts", content: "export {};\n" }));
      expect(readFileSync(join(h.cwd, "src", "novo.ts"), "utf8")).toBe("export {};\n");
      // ...but not in a folder that does not exist.
      expect(await h.failure(h.files.write({ threadId: h.thread.id, path: "x/y.ts", content: "" }))).toBe("NotFound");

      const changed = h.events.filter(
        (event) => event.type === "git.changed" && (event.payload as { threadId: string }).threadId === h.thread.id,
      );
      expect(changed.length).toBeGreaterThanOrEqual(2);
    },
    T,
  );

  test(
    "fails with FileConflict when the file changed since the read; overwrites without expectedMtime",
    async () => {
      const h = await makeHarness();
      const path = join(h.cwd, "README.md");
      const read = await h.run(h.files.read({ threadId: h.thread.id, path: "README.md" }));
      // The agent edits it meanwhile (a later mtime, whatever the clock resolution).
      writeFileSync(path, "# app do agente\n");
      const later = new Date(read.mtime + 5000);
      utimesSync(path, later, later);

      const exit = await h.failure(
        h.files.write({ threadId: h.thread.id, path: "README.md", content: "# meu\n", expectedMtime: read.mtime }),
      );
      expect(exit).toBe("FileConflict");
      expect(readFileSync(path, "utf8")).toBe("# app do agente\n");

      await h.run(h.files.write({ threadId: h.thread.id, path: "README.md", content: "# meu\n" }));
      expect(readFileSync(path, "utf8")).toBe("# meu\n");

      // Deleted in between: a conflict too.
      const again = await h.run(h.files.read({ threadId: h.thread.id, path: "README.md" }));
      rmSync(path);
      expect(
        await h.failure(
          h.files.write({ threadId: h.thread.id, path: "README.md", content: "x", expectedMtime: again.mtime }),
        ),
      ).toBe("FileConflict");
    },
    T,
  );
});
