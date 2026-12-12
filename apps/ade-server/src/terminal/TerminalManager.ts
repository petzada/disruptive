/**
 * Terminal manager: creates, writes to, resizes and closes the PTY terminals of the bottom panel.
 *
 * - Terminals are global (not tied to a thread) and live only in memory: nothing is persisted, and
 *   shutting the server down kills every one of them (spec m1/06).
 * - Output is batched per terminal (one `terminal.output` every `flushIntervalMs`, or sooner past
 *   `maxBufferedBytes`), so a chatty process does not flood the WebSocket.
 * - The manager does not know about RPC: it exposes plain effects and an event stream.
 *
 * Ported from T3 Code (`apps/server/src/terminal/Manager.ts`), heavily pruned: no history files,
 * no thread-scoped sessions, no subprocess polling, no snapshots.
 */
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { homedir, constants as osConstants } from "node:os";
import { basename, resolve } from "node:path";

import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BunPtyAdapter from "./BunPtyAdapter.ts";
import { PtyAdapter, type PtyExitEvent, type PtyProcess, type PtySpawnError } from "./PtyAdapter.ts";
import { resolveDefaultShell, type ShellCommand, terminalEnv } from "./shell.ts";

/** A terminal as the UI sees it (`Terminal` in docs/contracts/ade-rpc.md). */
export interface Terminal {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly status: "running" | "exited";
  readonly exitCode?: number;
}

export type TerminalEvent =
  | { readonly type: "terminal.output"; readonly id: string; readonly data: string }
  | { readonly type: "terminal.exited"; readonly id: string; readonly exitCode: number };

/** No terminal with this id (`NotFound` in the contract). */
export class TerminalNotFound extends Data.TaggedError("NotFound")<{ readonly id: string }> {
  override get message(): string {
    return `terminal not found: ${this.id}`;
  }
}

/** The requested working directory is not a folder (`NotAFolder` in the contract). */
export class TerminalNotAFolder extends Data.TaggedError("NotAFolder")<{ readonly path: string }> {
  override get message(): string {
    return `not a folder: ${this.path}`;
  }
}

export interface CreateTerminalInput {
  /** Working directory. Defaults to the manager's `defaultCwd`, else the user's home folder. */
  readonly cwd?: string;
  /**
   * Thread active when the terminal was opened. Accepted but unused for now: resolving the
   * thread's worktree (and the project folder) as the `cwd` arrives with the threads in M1.
   */
  readonly threadId?: string;
  readonly cols?: number;
  readonly rows?: number;
  /** Overrides the default shell for this terminal. */
  readonly shell?: ShellCommand;
}

export interface TerminalManagerShape {
  readonly create: (input?: CreateTerminalInput) => Effect.Effect<Terminal, PtySpawnError | TerminalNotAFolder>;
  readonly write: (id: string, data: string) => Effect.Effect<void, TerminalNotFound>;
  readonly resize: (id: string, cols: number, rows: number) => Effect.Effect<void, TerminalNotFound>;
  /** Kills the terminal's whole process tree and forgets it. */
  readonly close: (id: string) => Effect.Effect<void, TerminalNotFound>;
  readonly get: (id: string) => Effect.Effect<Terminal, TerminalNotFound>;
  readonly list: Effect.Effect<ReadonlyArray<Terminal>>;
  /** Output and exit of every terminal, from the moment the stream is run. */
  readonly events: Stream.Stream<TerminalEvent>;
  /** Same as `events`, but subscribed right away (nothing is missed between subscribing and reading). */
  readonly subscribe: Effect.Effect<PubSub.Subscription<TerminalEvent>, never, Scope.Scope>;
}

export class TerminalManager extends Context.Service<TerminalManager, TerminalManagerShape>()(
  "disruptive/ade/TerminalManager",
) {}

export interface TerminalManagerOptions {
  /** Shell of new terminals. Defaults to `resolveDefaultShell()` (the user setting comes in 1.8.2). */
  readonly shell?: ShellCommand;
  /** `cwd` when none is given. Defaults to the user's home folder. */
  readonly defaultCwd?: string;
  /** Base environment, before `terminalEnv` filters it. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Output batching window. Default 12 ms. */
  readonly flushIntervalMs?: number;
  /** Buffered output that forces a flush before the window ends. Default 64 KiB (in UTF-16 units). */
  readonly maxBufferedBytes?: number;
}

export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 30;
const MAX_DIMENSION = 1_000;
const DEFAULT_FLUSH_INTERVAL_MS = 12;
const DEFAULT_MAX_BUFFERED = 64 * 1024;

const clampDimension = (value: number | undefined, fallback: number) => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_DIMENSION, Math.max(1, Math.floor(value)));
};

/** Exit code for the event: the real one, or 128 + signal number (143 for SIGTERM), or 1. */
export const exitCodeOf = (event: PtyExitEvent): number => {
  if (event.exitCode !== null) return event.exitCode;
  const number = event.signal ? osConstants.signals[event.signal as NodeJS.Signals] : undefined;
  return number === undefined ? 1 : 128 + number;
};

const isFolder = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

interface Session {
  terminal: Terminal;
  readonly process: PtyProcess;
  buffer: string;
  timer: ReturnType<typeof setTimeout> | undefined;
  closing: Promise<void> | undefined;
  readonly exited: Promise<void>;
  readonly detach: () => void;
}

export const make = (options: TerminalManagerOptions = {}) =>
  Effect.gen(function* () {
    const pty = yield* PtyAdapter;
    const pubsub = yield* PubSub.unbounded<TerminalEvent>();
    const sessions = new Map<string, Session>();
    const flushInterval = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    const maxBuffered = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED;
    let defaultShell: ShellCommand | undefined = options.shell;

    const flush = (id: string, session: Session) => {
      if (session.timer !== undefined) {
        clearTimeout(session.timer);
        session.timer = undefined;
      }
      if (session.buffer.length === 0) return;
      const data = session.buffer;
      session.buffer = "";
      PubSub.publishUnsafe(pubsub, { type: "terminal.output", id, data });
    };

    const lookup = (id: string) =>
      Effect.suspend(() => {
        const session = sessions.get(id);
        return session === undefined ? Effect.fail(new TerminalNotFound({ id })) : Effect.succeed(session);
      });

    const create: TerminalManagerShape["create"] = (input = {}) =>
      Effect.gen(function* () {
        const cwd = resolve(input.cwd ?? options.defaultCwd ?? homedir());
        if (!isFolder(cwd)) return yield* Effect.fail(new TerminalNotAFolder({ path: cwd }));
        const cols = clampDimension(input.cols, DEFAULT_COLS);
        const rows = clampDimension(input.rows, DEFAULT_ROWS);
        defaultShell ??= resolveDefaultShell();
        const shell = input.shell ?? defaultShell;
        const ptyProcess = yield* pty.spawn({
          shell: shell.shell,
          args: shell.args ?? [],
          cwd,
          cols,
          rows,
          env: terminalEnv(options.env ?? process.env),
        });

        const id = randomUUID();
        let markExited: () => void = () => {};
        const exited = new Promise<void>((done) => {
          markExited = done;
        });
        const offData = ptyProcess.onData((data) => {
          const current = sessions.get(id);
          if (current === undefined) return;
          current.buffer += data;
          if (current.buffer.length >= maxBuffered) flush(id, current);
          else current.timer ??= setTimeout(() => flush(id, current), flushInterval);
        });
        const offExit = ptyProcess.onExit((event) => {
          const current = sessions.get(id);
          if (current !== undefined) {
            flush(id, current);
            const exitCode = exitCodeOf(event);
            current.terminal = { ...current.terminal, status: "exited", exitCode };
            PubSub.publishUnsafe(pubsub, { type: "terminal.exited", id, exitCode });
          }
          markExited();
        });

        const terminal: Terminal = { id, title: basename(cwd) || cwd, cwd, cols, rows, status: "running" };
        sessions.set(id, {
          terminal,
          process: ptyProcess,
          buffer: "",
          timer: undefined,
          closing: undefined,
          exited,
          detach: () => {
            offData();
            offExit();
          },
        });
        yield* Effect.logDebug("terminal.created").pipe(
          Effect.annotateLogs({ terminalId: id, pid: ptyProcess.pid, shell: shell.shell }),
        );
        return terminal;
      });

    const write: TerminalManagerShape["write"] = (id, data) =>
      Effect.map(lookup(id), (session) => {
        if (session.terminal.status === "running" && session.closing === undefined) session.process.write(data);
      });

    const resize: TerminalManagerShape["resize"] = (id, cols, rows) =>
      Effect.map(lookup(id), (session) => {
        const nextCols = clampDimension(cols, session.terminal.cols);
        const nextRows = clampDimension(rows, session.terminal.rows);
        if (nextCols === session.terminal.cols && nextRows === session.terminal.rows) return;
        session.terminal = { ...session.terminal, cols: nextCols, rows: nextRows };
        if (session.terminal.status === "running") session.process.resize(nextCols, nextRows);
      });

    /** Kills the tree, waits for the exit event to be published, then forgets the terminal. */
    const shutdown = (id: string, session: Session): Promise<void> => {
      session.closing ??= (async () => {
        await session.process.kill();
        // The exit event normally follows the kill; do not hang on it if the process never reports.
        await Promise.race([session.exited, new Promise((done) => setTimeout(done, 1_000))]);
        flush(id, session);
        session.detach();
        sessions.delete(id);
      })();
      return session.closing;
    };

    const close: TerminalManagerShape["close"] = (id) =>
      Effect.flatMap(lookup(id), (session) =>
        Effect.promise(() => shutdown(id, session)).pipe(
          Effect.tap(() => Effect.logDebug("terminal.closed").pipe(Effect.annotateLogs({ terminalId: id }))),
        ),
      );

    yield* Effect.addFinalizer(() =>
      // The PubSub is left open: subscribers are interrupted by their own scopes, and shutting it
      // here could drop the last `terminal.exited` events before they are read.
      Effect.promise(() => Promise.all([...sessions].map(([id, session]) => shutdown(id, session)))),
    );

    return TerminalManager.of({
      create,
      write,
      resize,
      close,
      get: (id) => Effect.map(lookup(id), (session) => session.terminal),
      list: Effect.sync(() => [...sessions.values()].map((session) => session.terminal)),
      events: Stream.fromPubSub(pubsub),
      subscribe: PubSub.subscribe(pubsub),
    });
  });

/** The manager over a given `PtyAdapter`. */
export const layer = (options: TerminalManagerOptions = {}): Layer.Layer<TerminalManager, never, PtyAdapter> =>
  Layer.effect(TerminalManager, make(options));

/** The manager over Bun's terminal API. */
export const layerBun = (options: TerminalManagerOptions = {}): Layer.Layer<TerminalManager> =>
  layer(options).pipe(Layer.provide(BunPtyAdapter.layer));
