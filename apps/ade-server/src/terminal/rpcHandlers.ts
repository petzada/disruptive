/** Handlers of the `terminal.*` RPCs: a thin mapping from the contract onto the `TerminalManager`. */
import { NotAFolder, NotFound } from "@disruptive/contracts";
import * as Effect from "effect/Effect";

import { ThreadService } from "../thread/ThreadService.ts";
import { TerminalManager } from "./TerminalManager.ts";

const notFound = () => new NotFound();

export const makeTerminalHandlers = Effect.gen(function* () {
  const terminals = yield* TerminalManager;
  const threads = yield* ThreadService;

  /**
   * The folder of a new terminal: the explicit `cwd`; else the workspace of `threadId` (its worktree,
   * or the project folder for a folder thread), `NotFound` when there is no such thread; else
   * `undefined` (the manager's default, the user's home folder).
   */
  const cwdOf = (input: { readonly cwd?: string; readonly threadId?: string }) =>
    input.cwd !== undefined || input.threadId === undefined
      ? Effect.succeed(input.cwd)
      : Effect.map(threads.find(input.threadId), (thread) => thread.workspace.path);

  return {
    "terminal.create": (input: {
      readonly cwd?: string;
      readonly threadId?: string;
      readonly cols?: number;
      readonly rows?: number;
    }) =>
      Effect.gen(function* () {
        const cwd = yield* cwdOf(input);
        return yield* terminals.create({
          ...(cwd === undefined ? {} : { cwd }),
          ...(input.cols === undefined ? {} : { cols: input.cols }),
          ...(input.rows === undefined ? {} : { rows: input.rows }),
        });
      }).pipe(
        Effect.catchTags({
          NotAFolder: () => Effect.fail(new NotAFolder()),
          // No contract error fits a shell that cannot start: it reaches the UI as a defect.
          PtySpawnError: (error) =>
            Effect.logError("terminal.spawn_failed").pipe(
              Effect.annotateLogs({ shell: error.shell, cause: String(error.cause) }),
              Effect.andThen(Effect.die(error)),
            ),
        }),
      ),
    "terminal.write": (input: { readonly id: string; readonly data: string }) =>
      terminals.write(input.id, input.data).pipe(Effect.as({}), Effect.mapError(notFound)),
    "terminal.resize": (input: { readonly id: string; readonly cols: number; readonly rows: number }) =>
      terminals.resize(input.id, input.cols, input.rows).pipe(Effect.as({}), Effect.mapError(notFound)),
    "terminal.close": (input: { readonly id: string }) =>
      terminals.close(input.id).pipe(Effect.as({}), Effect.mapError(notFound)),
    "terminal.list": () => terminals.list,
    // One `terminal.snapshot` per open terminal first (its recent output), then the live stream.
    "terminal.subscribe": () => terminals.events,
  } as const;
});
