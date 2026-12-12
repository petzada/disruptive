/** Handlers of the `terminal.*` RPCs: a thin mapping from the contract onto the `TerminalManager`. */
import { NotAFolder, NotFound } from "@disruptive/contracts";
import * as Effect from "effect/Effect";

import { TerminalManager } from "./TerminalManager.ts";

const notFound = () => new NotFound();

export const makeTerminalHandlers = Effect.gen(function* () {
  const terminals = yield* TerminalManager;
  return {
    "terminal.create": (input: {
      readonly cwd?: string;
      readonly threadId?: string;
      readonly cols?: number;
      readonly rows?: number;
    }) =>
      terminals.create(input).pipe(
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
    "terminal.subscribe": () => terminals.events,
  } as const;
});
