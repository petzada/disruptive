/**
 * Setup of a new worktree (spec m1/02 §Criação items 7–8, ADR 0003 §Thread = worktree).
 *
 * After `thread.create` makes a worktree, `start` looks in it for `.disruptive/setup.ps1` (or
 * `setup.sh` with Git Bash), else a lockfile (`plan.ts`), and runs it there:
 * - nothing to run (or a thread in the project folder): the first message goes to the agent at once;
 * - while it runs: `setup.status = "running"`, the output goes out live as the ephemeral event
 *   `thread.setupOutput {threadId, data}`, and the first message is held (`setup_pending`). The agent
 *   only starts after the setup (item 8): `message.send` is `Busy` meanwhile (`guardSend`);
 * - success: `succeeded`, then the held message goes to the agent;
 * - an install (not a script) that exits with an error runs once more, after "Tentando de novo…" in the
 *   output (issue #145);
 * - failure (exit code, time limit, could not start, cancelled): `failed`, the thread is `error`, the
 *   worktree stays. `rerun` ("Tentar de novo") runs it again; `skip` ("Continuar mesmo assim") marks it
 *   `skipped` and sends the held message. `message.send` stays `Busy` until one of them;
 * - the server stopped in the middle: the process tree is killed, and on the next start the setup is
 *   `failed` (`interrupted`), with the message still held.
 *
 * The last 64 KB of output are saved with the final state (`thread.get` → `setupOutput`; while it runs,
 * `liveOutput`). `cancel` kills a running setup (for archiving, issue 1.2.3).
 */
import type { Part, Thread, ThreadSetup } from "@disruptive/contracts";
import { Busy, type NotFound } from "@disruptive/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { Orchestrator } from "../orchestration/Orchestrator.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { type DetectOptions, detectSetup, type Env, type SetupPlan } from "./plan.ts";
import { runSetupProcess, type SetupRunner, type SetupRunResult } from "./run.ts";

/** Default time limit of a setup: 10 minutes (a cold install of a big monorepo fits). */
export const DEFAULT_SETUP_TIMEOUT_MS = 10 * 60_000;
/** How much output is kept (characters, from the end). */
export const SETUP_OUTPUT_LIMIT = 64 * 1024;
/** On shutdown, how long a killed setup gets to go away. */
const SHUTDOWN_WAIT_MS = 5_000;

export interface WorktreeSetupOptions {
  /** Time limit of a setup. Default 10 min. */
  readonly timeoutMs?: number;
  /** Base environment of the setup process (the server's own `ADE_*`/`DISRUPTIVE_*` are removed). */
  readonly env?: Env;
  /** Platform, `which` and fake package managers (tests). */
  readonly detect?: DetectOptions;
  /** Starts the process. Default: `Bun.spawn` with pipes and kill of the tree. */
  readonly runner?: SetupRunner;
}

export interface WorktreeSetupShape {
  /** After `thread.create`: runs the setup of the worktree, then sends `parts` to the agent. */
  readonly start: (thread: Thread, parts: ReadonlyArray<Part>) => Effect.Effect<void>;
  /** "Tentar de novo": detects and runs the setup again. `Busy` while it runs. */
  readonly rerun: (id: string) => Effect.Effect<Thread, NotFound | Busy>;
  /** "Continuar mesmo assim": after a failure, `skipped` and the held message goes. `Busy` while it runs. */
  readonly skip: (id: string) => Effect.Effect<Thread, NotFound | Busy>;
  /** Kills a running setup (it ends `failed`, `cancelled`). Nothing when none runs. */
  readonly cancel: (id: string) => Effect.Effect<void>;
  /** `Busy` while the setup runs or after it failed (the agent waits for it); else nothing. */
  readonly guardSend: (id: string) => Effect.Effect<void, Busy>;
  /** Output of a running setup so far, or `undefined`. */
  readonly liveOutput: (id: string) => string | undefined;
}

export class WorktreeSetup extends Context.Service<WorktreeSetup, WorktreeSetupShape>()(
  "disruptive/ade/WorktreeSetup",
) {}

/** `BUN_*` the user may set for installs (install folder, cache, registry): these stay. */
const KEPT_BUN = /^BUN_(INSTALL(_.+)?|CONFIG_.+)$/;
/** What `bun run`/`npm run` put in the environment of a script (dev server): not the user's. */
const SCRIPT_RUNNER = /^(NPM_(LIFECYCLE_.+|PACKAGE_.+|EXECPATH|NODE_EXECPATH|COMMAND|CONFIG_USER_AGENT)|INIT_CWD)$/;

/**
 * The environment of a setup is the user's, not the server's (issue #145):
 * - the server's own variables (`ADE_TOKEN`, `DISRUPTIVE_ADE_TOKEN`...) never reach a script;
 * - `NODE_ENV` goes: the desktop starts the sidecar with `NODE_ENV=production`, and `npm ci` then
 *   skips the devDependencies;
 * - `BUN_*` of the Bun runtime inside the compiled sidecar go (`BUN_BE_BUN`...), except the user's
 *   install settings (`BUN_INSTALL*`, `BUN_CONFIG_*`);
 * - the variables of the script runner that started a dev server (`npm_lifecycle_*`...) go.
 */
export function setupEnv(base: Env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("ADE_") || upper.startsWith("DISRUPTIVE_")) continue;
    if (upper === "NODE_ENV" || SCRIPT_RUNNER.test(upper)) continue;
    if (upper.startsWith("BUN_") && !KEPT_BUN.test(upper)) continue;
    env[key] = value;
  }
  return env;
}

/** Written in the output before the second try of a failed install. */
export const SETUP_RETRY_LINE = "Tentando de novo…";

const keepTail = (text: string) => (text.length > SETUP_OUTPUT_LIMIT ? text.slice(-SETUP_OUTPUT_LIMIT) : text);

interface Run {
  readonly controller: AbortController;
  output: string;
  cancelled: boolean;
  /** Exit code of a first try of an install that failed and ran again. */
  retriedAfter: number | undefined;
  /** Settles when the process is gone (even if the fiber was interrupted). */
  done: Promise<void>;
  /** The fiber that saves the result. */
  fiber: Fiber.Fiber<void> | null;
}

export const make = (options: WorktreeSetupOptions = {}) =>
  Effect.gen(function* () {
    const threads = yield* ThreadService;
    const events = yield* ProjectEvents;
    const orchestrator = yield* Orchestrator;
    const scope = yield* Effect.scope;

    const timeoutMs = options.timeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
    const runner = options.runner ?? runSetupProcess;
    const env = setupEnv(options.env ?? process.env);
    const runs = new Map<string, Run>();
    /** Threads between "not running" and "running" in `rerun`, so two calls never start two setups. */
    const starting = new Set<string>();
    let closing = false;

    const nowIso = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

    /** Clears the held message and sends it to the agent (if there was one). */
    const release = (id: string, setup: ThreadSetup | null) =>
      Effect.gen(function* () {
        const pending = yield* threads.pendingMessage(id);
        const thread = yield* threads.updateSetup(id, { setup, status: "idle", pending: null });
        if (pending !== null && pending.length > 0) yield* orchestrator.sendInitial(id, pending);
        return thread;
      });

    const finalState = (base: ThreadSetup, result: SetupRunResult, finishedAt: string): ThreadSetup => {
      const ended = { kind: base.kind, command: base.command, startedAt: base.startedAt, finishedAt };
      switch (result.outcome) {
        case "exited":
          return result.exitCode === 0
            ? { ...ended, status: "succeeded", exitCode: 0 }
            : { ...ended, status: "failed", exitCode: result.exitCode, failure: "exit" };
        case "timeout":
          return { ...ended, status: "failed", failure: "timeout" };
        case "cancelled":
          return { ...ended, status: "failed", failure: "cancelled" };
        case "spawn":
          return { ...ended, status: "failed", failure: "spawn" };
      }
    };

    /** Runs `plan` in the background; the state `running` is already saved. */
    const launch = (id: string, cwd: string, plan: SetupPlan, setup: ThreadSetup) =>
      Effect.gen(function* () {
        yield* Effect.logInfo("thread.setup.started").pipe(
          Effect.annotateLogs({ threadId: id, kind: plan.kind, command: plan.label, argv: plan.argv.join(" ") }),
        );
        const run: Run = {
          controller: new AbortController(),
          output: "",
          cancelled: false,
          retriedAfter: undefined,
          done: Promise.resolve(),
          fiber: null,
        };
        const onOutput = (data: string) => {
          run.output = keepTail(run.output + data);
          Effect.runSync(events.publishEphemeral("thread.setupOutput", { threadId: id, data }));
        };
        // Started here, not in the fiber: shutting down interrupts the fiber, never the process wait.
        const once = () => runner({ argv: plan.argv, cwd, env, timeoutMs, onOutput, signal: run.controller.signal });
        // An install that failed tries once more (issue #145: a first `bun install` failed, the second
        // passed). Only an exit code: a time limit, a cancel or a process that never started do not.
        const exited = once().then((first) => {
          const retry =
            plan.kind === "install" &&
            first.outcome === "exited" &&
            first.exitCode !== 0 &&
            !run.controller.signal.aborted &&
            !closing;
          if (!retry) return first;
          run.retriedAfter = first.exitCode;
          onOutput(`\n${SETUP_RETRY_LINE}\n`);
          return once();
        });
        run.done = exited.then(() => undefined);
        runs.set(id, run);

        const save = Effect.gen(function* () {
          const result = yield* Effect.promise(() => exited);
          // Shutting down: the next start marks it `interrupted`.
          if (closing && !run.cancelled) return;
          if (run.retriedAfter !== undefined) {
            yield* Effect.logInfo("thread.setup.retried").pipe(
              Effect.annotateLogs({ threadId: id, firstExitCode: run.retriedAfter }),
            );
          }
          if (result.outcome === "spawn") onOutput(`${result.message}\n`);
          const final = finalState(setup, result, yield* nowIso);
          yield* Effect.logInfo("thread.setup.finished").pipe(
            Effect.annotateLogs({
              threadId: id,
              status: final.status,
              ...(final.exitCode === undefined ? {} : { exitCode: final.exitCode }),
              ...(final.failure === undefined ? {} : { failure: final.failure }),
            }),
          );
          if (final.status === "succeeded") {
            yield* threads.updateSetup(id, { setup: final, output: run.output });
            runs.delete(id);
            yield* release(id, final);
          } else {
            yield* threads.updateSetup(id, { setup: final, status: "error", output: run.output });
            runs.delete(id);
          }
        }).pipe(
          // An interrupted fiber (shutdown) keeps its entry, so the finalizer still kills the process.
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              if (runs.get(id) === run) runs.delete(id);
            }).pipe(
              Effect.andThen(Effect.logError("thread.setup.failed")),
              Effect.annotateLogs({ threadId: id, cause: String(cause) }),
            ),
          ),
        );
        run.fiber = yield* Effect.forkIn(scope)(save);
      });

    /** Detects the setup of the thread's folder and starts it; `false` when there is nothing to run. */
    const begin = (thread: Thread, pending: ReadonlyArray<Part> | undefined) =>
      Effect.gen(function* () {
        const plan = detectSetup(thread.workspace.path, options.detect);
        if (plan === null) return false;
        const setup: ThreadSetup = {
          status: "running",
          kind: plan.kind,
          command: plan.label,
          startedAt: yield* nowIso,
        };
        yield* threads.updateSetup(thread.id, {
          setup,
          status: "idle",
          output: null,
          ...(pending === undefined ? {} : { pending: pending.length > 0 ? pending : null }),
        });
        yield* launch(thread.id, thread.workspace.path, plan, setup);
        return true;
      });

    const start: WorktreeSetupShape["start"] = (thread, parts) =>
      Effect.gen(function* () {
        const started = thread.workspace.kind === "worktree" ? yield* begin(thread, parts) : false;
        if (!started) yield* orchestrator.sendInitial(thread.id, parts);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("thread.setup.start.failed").pipe(
            Effect.annotateLogs({ threadId: thread.id, cause: String(cause) }),
          ),
        ),
        Effect.withSpan("WorktreeSetup.start"),
      );

    const rerun: WorktreeSetupShape["rerun"] = (id) =>
      Effect.gen(function* () {
        const thread = yield* threads.find(id);
        if (runs.has(id) || starting.has(id)) return yield* Effect.fail(new Busy());
        starting.add(id);
        return yield* Effect.gen(function* () {
          const started = yield* begin(thread, undefined);
          // Nothing to run any more (the script was removed): the agent can start.
          if (!started) return yield* release(id, null);
          return yield* threads.find(id);
        }).pipe(Effect.ensuring(Effect.sync(() => starting.delete(id))));
      }).pipe(Effect.withSpan("WorktreeSetup.rerun"));

    const skip: WorktreeSetupShape["skip"] = (id) =>
      Effect.gen(function* () {
        const thread = yield* threads.find(id);
        if (runs.has(id) || starting.has(id) || thread.setup?.status === "running") {
          return yield* Effect.fail(new Busy());
        }
        if (thread.setup?.status !== "failed") return thread;
        return yield* release(id, { ...thread.setup, status: "skipped" });
      }).pipe(Effect.withSpan("WorktreeSetup.skip"));

    const cancel: WorktreeSetupShape["cancel"] = (id) =>
      Effect.gen(function* () {
        const run = runs.get(id);
        if (run === undefined) return;
        run.cancelled = true;
        run.controller.abort();
        if (run.fiber !== null) yield* Effect.exit(Fiber.join(run.fiber));
      });

    const guardSend: WorktreeSetupShape["guardSend"] = (id) =>
      threads.find(id).pipe(
        Effect.flatMap((thread) =>
          runs.has(id) || thread.setup?.status === "running" || thread.setup?.status === "failed"
            ? Effect.fail(new Busy())
            : Effect.void,
        ),
        // An unknown thread is the orchestrator's `NotFound`.
        Effect.catchTag("NotFound", () => Effect.void),
      );

    // A setup the previous run left `running` was killed with it.
    for (const thread of yield* threads.runningSetups) {
      if (thread.setup === undefined) continue;
      yield* threads.updateSetup(thread.id, {
        setup: { ...thread.setup, status: "failed", failure: "interrupted", finishedAt: yield* nowIso },
        status: "error",
      });
      yield* Effect.logInfo("thread.setup.interrupted").pipe(Effect.annotateLogs({ threadId: thread.id }));
    }

    // Stopping the server kills every running setup (and its tree).
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        closing = true;
        const pending = [...runs.values()];
        for (const run of pending) run.controller.abort();
        await Promise.race([
          Promise.all(pending.map((run) => run.done)),
          new Promise((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS)),
        ]);
      }),
    );

    return WorktreeSetup.of({
      start,
      rerun,
      skip,
      cancel,
      guardSend,
      liveOutput: (id) => runs.get(id)?.output,
    });
  });

/** `WorktreeSetup` over the threads, the event bus and the orchestrator (for the held first message). */
export const layer = (options: WorktreeSetupOptions = {}) => Layer.effect(WorktreeSetup, make(options));
