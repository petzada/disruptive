import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Part, Thread } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as Scope from "effect/Scope";

import { Orchestrator } from "../orchestration/Orchestrator.ts";
import { layerServices as layerPersistenceServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { gitEnv } from "../project/git.ts";
import { type LiveEvent, ProjectEvents } from "../project/ProjectEvents.ts";
import * as ProjectServiceModule from "../project/ProjectService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import * as ThreadServiceModule from "../thread/ThreadService.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { detectSetup, findBash, findBun } from "./plan.ts";
import { runSetupProcess } from "./run.ts";
import {
  layer,
  SETUP_RETRY_LINE,
  setupEnv,
  WorktreeSetup,
  type WorktreeSetupOptions,
  type WorktreeSetupShape,
} from "./WorktreeSetup.ts";

const isWindows = process.platform === "win32";

let base: string;
beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-setup-test-")));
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

/** Writes `files` (relative paths) under `dir`. */
const writeFiles = (dir: string, files: Record<string, string>) => {
  for (const [file, content] of Object.entries(files)) {
    const path = join(dir, file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  }
};

/** A fake package manager: Bun running a line of JavaScript. Never a real install, never the network. */
const fakeManager = (code: string) => [process.execPath, "-e", code];

// --- plan -------------------------------------------------------------------------------------------

describe("detectSetup", () => {
  const which = (found: Record<string, string>) => (command: string) => found[command] ?? null;

  test("nothing to run → null", () => {
    expect(detectSetup(freshDir("empty"), { which: which({}) })).toBeNull();
  });

  test("Windows: setup.ps1 comes first, with PowerShell 7 when it is on the PATH", () => {
    const dir = freshDir("ps1");
    writeFiles(dir, { ".disruptive/setup.ps1": "", ".disruptive/setup.sh": "", "bun.lock": "" });
    const plan = detectSetup(dir, { platform: "win32", which: which({ pwsh: "C:\\pwsh\\pwsh.exe" }) });
    expect(plan).toEqual({
      kind: "script",
      label: ".disruptive/setup.ps1",
      argv: [
        "C:\\pwsh\\pwsh.exe",
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(dir, ".disruptive/setup.ps1"),
      ],
    });
  });

  test("Windows without pwsh: Windows PowerShell", () => {
    const dir = freshDir("ps1-51");
    writeFiles(dir, { ".disruptive/setup.ps1": "" });
    const plan = detectSetup(dir, { platform: "win32", env: { SystemRoot: "C:\\Windows" }, which: which({}) });
    expect(plan?.argv[0]).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });

  test("setup.sh: Git Bash next to git on Windows (never WSL), bash elsewhere; first on POSIX", () => {
    const dir = freshDir("sh");
    writeFiles(dir, { ".disruptive/setup.sh": "", ".disruptive/setup.ps1": "" });
    const posix = detectSetup(dir, {
      platform: "linux",
      which: which({ bash: "/usr/bin/bash", pwsh: "/usr/bin/pwsh" }),
    });
    expect(posix).toEqual({
      kind: "script",
      label: ".disruptive/setup.sh",
      argv: ["/usr/bin/bash", join(dir, ".disruptive/setup.sh")],
    });

    // The Git Bash lookup uses Windows paths: checked on the Windows runner only.
    if (!isWindows) return;
    const gitRoot = freshDir("Git");
    writeFiles(gitRoot, { "cmd/git.exe": "", "bin/bash.exe": "" });
    expect(
      findBash("win32", {}, which({ git: join(gitRoot, "cmd", "git.exe"), bash: "C:\\Windows\\System32\\bash.exe" })),
    ).toBe(join(gitRoot, "bin", "bash.exe"));
  });

  test("POSIX without pwsh: a setup.ps1 alone is skipped for the lockfile", () => {
    const dir = freshDir("ps1-posix");
    writeFiles(dir, { ".disruptive/setup.ps1": "", "bun.lock": "" });
    expect(detectSetup(dir, { platform: "linux", which: which({ bun: "/usr/bin/bun" }) })).toEqual({
      kind: "install",
      label: "bun install",
      argv: ["/usr/bin/bun", "install"],
    });
  });

  test("lockfiles in the order of the spec: bun.lock, package-lock.json, pnpm-lock.yaml", () => {
    const all = freshDir("locks");
    writeFiles(all, { "bun.lock": "", "package-lock.json": "", "pnpm-lock.yaml": "", "yarn.lock": "" });
    expect(detectSetup(all, { platform: "linux", which: which({}) })?.label).toBe("bun install");

    const npm = freshDir("npm");
    writeFiles(npm, { "package-lock.json": "", "pnpm-lock.yaml": "" });
    expect(detectSetup(npm, { platform: "linux", which: which({ npm: "/usr/bin/npm" }) })).toEqual({
      kind: "install",
      label: "npm ci",
      argv: ["/usr/bin/npm", "ci"],
    });

    const pnpm = freshDir("pnpm");
    writeFiles(pnpm, { "pnpm-lock.yaml": "" });
    expect(detectSetup(pnpm, { platform: "linux", which: which({}) })?.argv).toEqual([
      "pnpm",
      "install",
      "--frozen-lockfile",
    ]);

    // yarn is not in the spec.
    const yarn = freshDir("yarn");
    writeFiles(yarn, { "yarn.lock": "" });
    expect(detectSetup(yarn, { platform: "linux", which: which({}) })).toBeNull();
  });

  test("Windows: a .cmd shim runs through cmd.exe", () => {
    const dir = freshDir("npm-win");
    writeFiles(dir, { "package-lock.json": "" });
    const shim = "C:\\Program Files\\nodejs\\npm.cmd";
    expect(detectSetup(dir, { platform: "win32", which: which({ npm: shim }) })?.argv).toEqual([
      "cmd.exe",
      "/d",
      "/c",
      shim,
      "ci",
    ]);
  });

  test("an injected manager replaces the command, not the label", () => {
    const dir = freshDir("fake");
    writeFiles(dir, { "bun.lock": "" });
    const fake = fakeManager("1");
    expect(detectSetup(dir, { installCommands: { bun: fake } })).toEqual({
      kind: "install",
      label: "bun install",
      argv: fake,
    });
  });
});

describe("the bun of an install (issue #145)", () => {
  const which = (found: Record<string, string>) => (command: string) => found[command] ?? null;

  test("never the server's own executable (the compiled sidecar), even when it is what the PATH finds", () => {
    const dir = freshDir("bun-exec");
    writeFiles(dir, { "bun.lock": "" });
    // The fallback looks at real files: the platform of the runner.
    const exe = isWindows ? "bun.exe" : "bun";
    const sidecar = isWindows ? "C:\\Apps\\disruptive\\disruptive-ade.exe" : "/opt/disruptive/disruptive-ade";
    const home = freshDir("home");
    writeFiles(home, { [`.bun/bin/${exe}`]: "" });
    const plan = detectSetup(dir, {
      platform: process.platform,
      env: { USERPROFILE: home, HOME: home },
      which: which({ bun: sidecar }),
      execPath: sidecar,
    });
    expect(plan?.argv).toEqual([join(home, ".bun", "bin", exe), "install"]);
    expect(plan?.argv[0]).not.toBe(sidecar);
  });

  test("the bun on the PATH when it is not the server", () => {
    expect(findBun("linux", {}, which({ bun: "/usr/bin/bun" }), "/opt/disruptive/disruptive-ade")).toBe("/usr/bin/bun");
    // Case and separators do not hide the server's own path on Windows.
    expect(findBun("win32", {}, which({ bun: "C:\\X\\BUN.EXE" }), "c:/x/bun.exe")).toBe("bun");
  });

  test("by default, never process.execPath", () => {
    const dir = freshDir("bun-default");
    writeFiles(dir, { "bun.lock": "" });
    const plan = detectSetup(dir, { which: which({ bun: process.execPath }), env: {} });
    expect(plan?.argv[0]).not.toBe(process.execPath);
  });
});

test("setupEnv drops the server's own variables", () => {
  expect(setupEnv({ PATH: "/bin", ADE_TOKEN: "secret", disruptive_x: "1", HOME: "/h", EMPTY: undefined })).toEqual({
    PATH: "/bin",
    HOME: "/h",
  });
});

test("setupEnv: the user's environment, not the sidecar's (NODE_ENV, Bun runtime, script runner)", () => {
  expect(
    setupEnv({
      PATH: "/bin",
      NODE_ENV: "production",
      BUN_BE_BUN: "1",
      BUN_OPTIONS: "--x",
      BUN_INSTALL: "/home/u/.bun",
      BUN_INSTALL_CACHE_DIR: "/cache",
      BUN_CONFIG_REGISTRY: "https://registry.example",
      npm_lifecycle_event: "dev",
      npm_execpath: "/bin/bun",
      npm_config_user_agent: "bun/1.4.5",
      npm_config_registry: "https://registry.example",
      INIT_CWD: "/repo",
    }),
  ).toEqual({
    PATH: "/bin",
    BUN_INSTALL: "/home/u/.bun",
    BUN_INSTALL_CACHE_DIR: "/cache",
    BUN_CONFIG_REGISTRY: "https://registry.example",
    npm_config_registry: "https://registry.example",
  });
});

// --- run --------------------------------------------------------------------------------------------

describe("runSetupProcess", () => {
  const env = setupEnv(process.env);
  const collect = () => {
    const chunks: Array<string> = [];
    return { chunks, onOutput: (data: string) => chunks.push(data) };
  };

  test("streams stdout and stderr and gives the exit code", async () => {
    const out = collect();
    const result = await runSetupProcess({
      argv: fakeManager("console.log('out'); console.error('err'); process.exit(3)"),
      cwd: freshDir("run"),
      env,
      timeoutMs: 30_000,
      onOutput: out.onOutput,
    });
    expect(result).toEqual({ outcome: "exited", exitCode: 3 });
    const text = out.chunks.join("");
    expect(text).toContain("out");
    expect(text).toContain("err");
  }, 30_000);

  test("time limit: kills the tree and says timeout", async () => {
    const started = Date.now();
    const result = await runSetupProcess({
      argv: fakeManager("setTimeout(() => {}, 60_000)"),
      cwd: freshDir("timeout"),
      env,
      timeoutMs: 300,
      onOutput: () => {},
    });
    expect(result).toEqual({ outcome: "timeout" });
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 30_000);

  test("abort: kills the tree and says cancelled", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const result = await runSetupProcess({
      argv: fakeManager("setTimeout(() => {}, 60_000)"),
      cwd: freshDir("abort"),
      env,
      timeoutMs: 60_000,
      onOutput: () => {},
      signal: controller.signal,
    });
    expect(result).toEqual({ outcome: "cancelled" });
  }, 30_000);

  test("a missing program is a spawn failure", async () => {
    const result = await runSetupProcess({
      argv: [join(freshDir("missing"), "no-such-program")],
      cwd: freshDir("missing-cwd"),
      env,
      timeoutMs: 5_000,
      onOutput: () => {},
    });
    expect(result.outcome).toBe("spawn");
  });
});

// --- service ----------------------------------------------------------------------------------------

type Services = WorktreeSetup | ThreadService | ProjectService | ProjectEvents;

interface App {
  readonly run: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<A>;
  readonly exit: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<Exit.Exit<A, E>>;
  readonly events: Array<LiveEvent>;
  /** First messages the fake orchestrator got. */
  readonly sent: Array<{ readonly threadId: string; readonly parts: ReadonlyArray<Part> }>;
  readonly close: () => Promise<void>;
}

const apps: Array<App> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(References.MinimumLogLevel, "Error"));

const testEnv = gitEnv(process.env, {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
});

async function boot(dataDir: string, options: WorktreeSetupOptions = {}): Promise<App> {
  const scope = Effect.runSync(Scope.make());
  const sent: App["sent"] = [];
  const fakeOrchestrator = Layer.succeed(
    Orchestrator,
    Orchestrator.of({
      send: () => Effect.die("not in these tests"),
      sendInitial: (threadId, parts) => Effect.sync(() => void sent.push({ threadId, parts })),
      interrupt: () => Effect.void,
      release: () => Effect.void,
      decide: () => Effect.void,
      status: () => Effect.die("not in these tests"),
      queueList: () => Effect.die("not in these tests"),
      queueEdit: () => Effect.die("not in these tests"),
      queueRemove: () => Effect.die("not in these tests"),
      queueReorder: () => Effect.die("not in these tests"),
      queuePause: () => Effect.die("not in these tests"),
      queueResume: () => Effect.die("not in these tests"),
      queueSendNow: () => Effect.die("not in these tests"),
      compact: () => Effect.void,
      isCompacting: () => false,
    }),
  );
  const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Título") }));
  const layerApp = layer(options).pipe(
    Layer.provide(fakeOrchestrator),
    Layer.provideMerge(
      ThreadServiceModule.layer({ env: testEnv, worktreesDir: join(dataDir, "worktrees") }).pipe(
        Layer.provide(fakeTitles),
      ),
    ),
    Layer.provideMerge(ProjectServiceModule.layer({ env: testEnv })),
    Layer.provideMerge(layerPersistenceServices),
    Layer.provideMerge(Sqlite.layerFromDataDir(dataDir)),
  );
  const context = await Effect.runPromise(quiet(Layer.buildWithScope(layerApp, scope)));
  const events: Array<LiveEvent> = [];
  const bus = Context.get(context, ProjectEvents);
  const subscription = await Effect.runPromise(bus.subscribe.pipe(Effect.provideService(Scope.Scope, scope)));
  Effect.runFork(
    Effect.forever(Effect.map(PubSub.take(subscription), (event) => events.push(event))).pipe(Effect.forkIn(scope)),
  );
  let closed = false;
  const app: App = {
    run: (effect) => Effect.runPromiseWith(context)(quiet(effect)),
    exit: (effect) => Effect.runPromiseExitWith(context)(quiet(effect)),
    events,
    sent,
    close: async () => {
      if (closed) return;
      closed = true;
      const index = apps.indexOf(app);
      if (index >= 0) apps.splice(index, 1);
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
  apps.push(app);
  return app;
}

async function waitFor<A>(check: () => Promise<A | undefined | false>, timeoutMs = 30_000): Promise<A> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const parts = (text: string): Array<Part> => [{ type: "text", text }];

/**
 * A thread in `dir` (a plain folder, so no git) started as if it had a worktree there: the setup only
 * looks at `workspace.path`.
 */
const startIn = (app: App, dir: string, message = "Conserta o login") =>
  app.run(
    Effect.gen(function* () {
      const project = yield* (yield* ProjectService).addFolder(dir);
      const created = yield* (yield* ThreadService).create({ projectId: project.id, text: message, mode: "folder" });
      const thread: Thread = {
        ...created,
        workspace: { kind: "worktree", path: dir, branch: "dsr/x", baseRef: "main" },
      };
      yield* (yield* WorktreeSetup).start(thread, parts(message));
      return created;
    }),
  );

const find = (app: App, id: string) =>
  app.run(
    Effect.gen(function* () {
      return yield* (yield* ThreadService).find(id);
    }),
  );
const detail = (app: App, id: string) =>
  app.run(
    Effect.gen(function* () {
      return yield* (yield* ThreadService).get(id);
    }),
  );
const settled = (app: App, id: string) =>
  waitFor(async () => {
    const thread = await find(app, id);
    return thread.setup?.status !== "running" && thread;
  });
const tagOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success";
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  return reason && reason._tag === "Fail" ? (reason.error as { _tag: string })._tag : "defect";
};
const withSetup = <A, E>(f: (s: WorktreeSetupShape) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* f(yield* WorktreeSetup);
  });

describe("WorktreeSetup", () => {
  test("nothing to run: no setup, and the first message goes at once", async () => {
    const app = await boot(freshDir("data"));
    const thread = await startIn(app, freshDir("plain"));
    expect((await find(app, thread.id)).setup).toBeUndefined();
    expect(app.sent).toEqual([{ threadId: thread.id, parts: parts("Conserta o login") }]);
  });

  test("a thread in the project folder never runs a setup", async () => {
    const app = await boot(freshDir("data"));
    const dir = freshDir("folder");
    writeFiles(dir, { "bun.lock": "" });
    const thread = await app.run(
      Effect.gen(function* () {
        const project = yield* (yield* ProjectService).addFolder(dir);
        const created = yield* (yield* ThreadService).create({ projectId: project.id, text: "Oi", mode: "folder" });
        yield* (yield* WorktreeSetup).start(created, parts("Oi"));
        return created;
      }),
    );
    expect((await find(app, thread.id)).setup).toBeUndefined();
    expect(app.sent).toHaveLength(1);
  });

  test("lockfile: runs the (fake) manager, streams the output, then sends the held message", async () => {
    const app = await boot(freshDir("data"), {
      detect: {
        installCommands: {
          bun: fakeManager("console.log('fake bun install'); require('fs').writeFileSync('installed.txt', 'ok')"),
        },
      },
    });
    const dir = freshDir("bun");
    writeFiles(dir, { "bun.lock": "" });
    const thread = await startIn(app, dir);

    const done = await settled(app, thread.id);
    expect(done.setup).toMatchObject({ status: "succeeded", kind: "install", command: "bun install", exitCode: 0 });
    expect(done.setup?.finishedAt).toBeDefined();
    expect(done.status).toBe("idle");
    expect(readFileSync(join(dir, "installed.txt"), "utf8")).toBe("ok");
    expect((await detail(app, thread.id)).setupOutput).toContain("fake bun install");
    await waitFor(async () => app.sent.length === 1);
    expect(app.sent).toEqual([{ threadId: thread.id, parts: parts("Conserta o login") }]);

    const live = app.events.filter((event) => event.type === "thread.setupOutput");
    expect(live.length).toBeGreaterThan(0);
    expect(live.every((event) => event.seq === null)).toBe(true);
    expect(live.map((event) => (event.payload as { data: string }).data).join("")).toContain("fake bun install");
    const statuses = app.events
      .filter((event) => event.type === "thread.updated")
      .map((event) => (event.payload as { thread: Thread }).thread.setup?.status);
    expect(statuses).toContain("running");
    expect(statuses).toContain("succeeded");
  }, 60_000);

  test("failure: thread in error, message held and send blocked; rerun after the fix sends it", async () => {
    const dir = freshDir("fails");
    const app = await boot(freshDir("data"), {
      detect: {
        installCommands: {
          bun: fakeManager("if (!require('fs').existsSync('fixed')) { console.error('boom'); process.exit(2) }"),
        },
      },
    });
    writeFiles(dir, { "bun.lock": "" });
    const thread = await startIn(app, dir);

    const failed = await settled(app, thread.id);
    expect(failed.setup).toMatchObject({ status: "failed", failure: "exit", exitCode: 2 });
    expect(failed.status).toBe("error");
    // The held message is on the thread, for the timeline ("aguardando o setup").
    expect(failed.setupPending).toEqual(parts("Conserta o login"));
    expect((await detail(app, thread.id)).setupOutput).toContain("boom");
    // An install that fails runs once more, and the output says so.
    expect((await detail(app, thread.id)).setupOutput?.split("boom")).toHaveLength(3);
    expect((await detail(app, thread.id)).setupOutput).toContain(SETUP_RETRY_LINE);
    expect(app.sent).toEqual([]);
    expect(tagOf(await app.exit(withSetup((s) => s.guardSend(thread.id))))).toBe("Busy");
    // The folder (the worktree) stays.
    expect(existsSync(dir)).toBe(true);

    writeFiles(dir, { fixed: "" });
    const rerun = await app.run(withSetup((s) => s.rerun(thread.id)));
    expect(rerun.setup?.status).toBe("running");
    expect(rerun.status).toBe("idle");
    const done = await settled(app, thread.id);
    expect(done.setup?.status).toBe("succeeded");
    await waitFor(async () => app.sent.length === 1);
    expect(app.sent[0]?.parts).toEqual(parts("Conserta o login"));
    expect((await find(app, thread.id)).setupPending).toBeUndefined();
    expect(tagOf(await app.exit(withSetup((s) => s.guardSend(thread.id))))).toBe("success");
  }, 60_000);

  test('an install that fails once passes on the second try, after "Tentando de novo…"', async () => {
    const code = [
      "const fs = require('fs');",
      "const n = fs.existsSync('tries') ? Number(fs.readFileSync('tries', 'utf8')) : 0;",
      "fs.writeFileSync('tries', String(n + 1));",
      "if (n === 0) { console.error('ENOENT: failed to link binaries'); process.exit(1) }",
      "console.log('installed');",
    ].join(" ");
    const app = await boot(freshDir("data"), { detect: { installCommands: { bun: fakeManager(code) } } });
    const dir = freshDir("flaky");
    writeFiles(dir, { "bun.lock": "" });
    const thread = await startIn(app, dir);

    const done = await settled(app, thread.id);
    expect(done.setup).toMatchObject({ status: "succeeded", exitCode: 0 });
    expect(readFileSync(join(dir, "tries"), "utf8")).toBe("2");
    const output = (await detail(app, thread.id)).setupOutput ?? "";
    expect(output.indexOf("ENOENT")).toBeLessThan(output.indexOf(SETUP_RETRY_LINE));
    expect(output.indexOf(SETUP_RETRY_LINE)).toBeLessThan(output.indexOf("installed"));
    await waitFor(async () => app.sent.length === 1);
  }, 60_000);

  test("a script that fails is not run again (it may not be safe to repeat)", async () => {
    const dir = freshDir("script-fails");
    const script = isWindows
      ? { ".disruptive/setup.ps1": "Add-Content -Path tries -Value x\nexit 1\n" }
      : { ".disruptive/setup.sh": "echo x >> tries\nexit 1\n" };
    writeFiles(dir, script);
    const app = await boot(freshDir("data"));
    const thread = await startIn(app, dir);
    const failed = await settled(app, thread.id);
    expect(failed.setup).toMatchObject({ status: "failed", kind: "script", exitCode: 1 });
    expect(readFileSync(join(dir, "tries"), "utf8").trim().split(/\r?\n/)).toHaveLength(1);
    expect((await detail(app, thread.id)).setupOutput ?? "").not.toContain(SETUP_RETRY_LINE);
  }, 60_000);

  test("skip after a failure: skipped, idle, and the held message goes", async () => {
    const app = await boot(freshDir("data"), { detect: { installCommands: { bun: fakeManager("process.exit(1)") } } });
    const dir = freshDir("skip");
    writeFiles(dir, { "bun.lock": "" });
    const thread = await startIn(app, dir);
    await settled(app, thread.id);

    const skipped = await app.run(withSetup((s) => s.skip(thread.id)));
    expect(skipped.setup).toMatchObject({ status: "skipped", failure: "exit", exitCode: 1 });
    expect(skipped.status).toBe("idle");
    expect(app.sent).toEqual([{ threadId: thread.id, parts: parts("Conserta o login") }]);
    expect(tagOf(await app.exit(withSetup((s) => s.guardSend(thread.id))))).toBe("success");
    // Skipping again sends nothing more.
    await app.run(withSetup((s) => s.skip(thread.id)));
    expect(app.sent).toHaveLength(1);
  }, 60_000);

  test("time limit: failed with timeout; while it runs, rerun and skip are Busy and the output is live", async () => {
    const app = await boot(freshDir("data"), {
      timeoutMs: 1_500,
      detect: { installCommands: { bun: fakeManager("console.log('working'); setTimeout(() => {}, 60_000)") } },
    });
    const dir = freshDir("slow");
    writeFiles(dir, { "bun.lock": "" });
    const thread = await startIn(app, dir);

    expect((await find(app, thread.id)).setup?.status).toBe("running");
    expect(tagOf(await app.exit(withSetup((s) => s.rerun(thread.id))))).toBe("Busy");
    expect(tagOf(await app.exit(withSetup((s) => s.skip(thread.id))))).toBe("Busy");
    expect(tagOf(await app.exit(withSetup((s) => s.guardSend(thread.id))))).toBe("Busy");
    await waitFor(async () => (await detail(app, thread.id)).setupOutput?.includes("working"));

    const done = await settled(app, thread.id);
    expect(done.setup).toMatchObject({ status: "failed", failure: "timeout" });
    expect(done.status).toBe("error");
    expect(app.sent).toEqual([]);
  }, 60_000);

  test("cancel kills a running setup: failed with cancelled", async () => {
    const app = await boot(freshDir("data"), {
      detect: { installCommands: { bun: fakeManager("setTimeout(() => {}, 60_000)") } },
    });
    const dir = freshDir("cancel");
    writeFiles(dir, { "bun.lock": "" });
    const thread = await startIn(app, dir);
    await app.run(withSetup((s) => s.cancel(thread.id)));
    const done = await find(app, thread.id);
    expect(done.setup).toMatchObject({ status: "failed", failure: "cancelled" });
    expect(app.sent).toEqual([]);
  }, 60_000);

  test("a setup the server left running is failed (interrupted) on the next start, message still held", async () => {
    const dataDir = freshDir("data");
    const dir = freshDir("restart");
    writeFiles(dir, { "bun.lock": "" });
    const options = { detect: { installCommands: { bun: fakeManager("setTimeout(() => {}, 60_000)") } } };
    const first = await boot(dataDir, options);
    const thread = await startIn(first, dir);
    await first.close();

    const second = await boot(dataDir, { detect: { installCommands: { bun: fakeManager("0") } } });
    const after = await find(second, thread.id);
    expect(after.setup).toMatchObject({ status: "failed", failure: "interrupted" });
    expect(after.status).toBe("error");
    await second.run(withSetup((s) => s.skip(thread.id)));
    expect(second.sent).toEqual([{ threadId: thread.id, parts: parts("Conserta o login") }]);
  }, 60_000);

  test.skipIf(!isWindows)(
    "Windows: .disruptive/setup.ps1 runs in the worktree made by thread.create",
    async () => {
      const repo = freshDir("repo-ps1");
      const git = (...args: string[]) => {
        const result = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
          cwd: repo,
          env: testEnv,
          encoding: "utf8",
        });
        if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      };
      git("init", "-q", "-b", "main");
      writeFiles(repo, {
        ".disruptive/setup.ps1":
          "Write-Output 'hello from ps1'\r\nSet-Content -Path marker.txt -Value ok\r\nexit 0\r\n",
        // The script wins over the lockfile: a real `bun install` would fail here.
        "bun.lock": "not a lockfile",
      });
      git("add", ".");
      git("commit", "-q", "-m", "init");

      const app = await boot(freshDir("data"));
      const thread = await app.run(
        Effect.gen(function* () {
          const project = yield* (yield* ProjectService).addFolder(repo);
          const created = yield* (yield* ThreadService).create({ projectId: project.id, text: "Oi" });
          yield* (yield* WorktreeSetup).start(created, parts("Oi"));
          return created;
        }),
      );
      expect(thread.workspace.kind).toBe("worktree");
      const done = await settled(app, thread.id);
      expect(done.setup).toMatchObject({ status: "succeeded", kind: "script", command: ".disruptive/setup.ps1" });
      expect(readFileSync(join(thread.workspace.path, "marker.txt"), "utf8").trim()).toBe("ok");
      expect(existsSync(join(repo, "marker.txt"))).toBe(false);
      expect((await detail(app, thread.id)).setupOutput).toContain("hello from ps1");
      await waitFor(async () => app.sent.length === 1);
    },
    120_000,
  );

  test.skipIf(isWindows)(
    "POSIX: .disruptive/setup.sh runs in the thread folder",
    async () => {
      const app = await boot(freshDir("data"));
      const dir = freshDir("sh");
      writeFiles(dir, { ".disruptive/setup.sh": "echo hello from sh\necho ok > marker.txt\nexit 0\n" });
      const thread = await startIn(app, dir);
      const done = await settled(app, thread.id);
      expect(done.setup).toMatchObject({ status: "succeeded", kind: "script", command: ".disruptive/setup.sh" });
      expect(readFileSync(join(dir, "marker.txt"), "utf8").trim()).toBe("ok");
      expect((await detail(app, thread.id)).setupOutput).toContain("hello from sh");
    },
    60_000,
  );

  test.skipIf(isWindows)(
    "POSIX: a failing setup.sh is failed with its exit code",
    async () => {
      const app = await boot(freshDir("data"));
      const dir = freshDir("sh-fail");
      writeFiles(dir, { ".disruptive/setup.sh": "echo nope >&2\nexit 7\n" });
      const thread = await startIn(app, dir);
      const done = await settled(app, thread.id);
      expect(done.setup).toMatchObject({ status: "failed", failure: "exit", exitCode: 7 });
      expect((await detail(app, thread.id)).setupOutput).toContain("nope");
    },
    60_000,
  );
});
