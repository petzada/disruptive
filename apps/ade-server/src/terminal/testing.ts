/** Test harness for the terminal manager: builds it in a scope and records its events. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as Scope from "effect/Scope";

import { type TerminalEvent, TerminalManager, type TerminalManagerShape } from "./TerminalManager.ts";

// Strips CSI/OSC/charset escape sequences, to look for plain text in terminal output.
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences start with ESC.
const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()][0-9A-Za-z]|\x1b[=>]/g;
export const stripAnsi = (text: string) => text.replace(ANSI, "");

export interface Harness {
  readonly manager: TerminalManagerShape;
  readonly events: TerminalEvent[];
  run<A, E>(effect: Effect.Effect<A, E>): Promise<A>;
  /** All output of a terminal so far, without escape sequences. */
  text(id: string): string;
  /** Waits until the output of `id` after offset `from` matches `pattern`. */
  waitFor(id: string, pattern: RegExp, options?: { from?: number; timeoutMs?: number }): Promise<RegExpExecArray>;
  waitForExit(id: string, timeoutMs?: number): Promise<number>;
  /** Shuts the manager down (as the server does when it stops). */
  dispose(): Promise<void>;
}

export async function makeHarness(layer: Layer.Layer<TerminalManager>): Promise<Harness> {
  const scope = Effect.runSync(Scope.make());
  const quiet = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.provideService(References.MinimumLogLevel, "Warn"));
  const context = await Effect.runPromise(quiet(Layer.buildWithScope(layer, scope)));
  const manager = Context.get(context, TerminalManager);
  // Its own scope, closed after the manager's, so the exits published on shutdown are still read.
  const subscriptionScope = Effect.runSync(Scope.make());
  const subscription = await Effect.runPromise(
    manager.subscribe.pipe(Effect.provideService(Scope.Scope, subscriptionScope)),
  );

  const events: TerminalEvent[] = [];
  const output = new Map<string, string>();
  const waiters = new Set<() => void>();
  const reader = Effect.runFork(
    Effect.forever(
      Effect.map(PubSub.take(subscription), (event) => {
        events.push(event);
        if (event.type === "terminal.output") output.set(event.id, (output.get(event.id) ?? "") + event.data);
        for (const wake of waiters) wake();
      }),
    ),
  );

  const until = async <A>(check: () => A | undefined, timeoutMs: number, what: string): Promise<A> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = check();
      if (value !== undefined) return value;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for ${what}`);
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(left, 200));
        waiters.add(wake);
      });
    }
  };

  const text = (id: string) => stripAnsi(output.get(id) ?? "");

  return {
    manager,
    events,
    run: (effect) => Effect.runPromise(quiet(effect)),
    text,
    waitFor: (id, pattern, options = {}) =>
      until(
        () => pattern.exec(text(id).slice(options.from ?? 0)) ?? undefined,
        options.timeoutMs ?? 30_000,
        `${pattern} in terminal output; got: ${JSON.stringify(text(id).slice(-400))}`,
      ),
    waitForExit: (id, timeoutMs = 30_000) =>
      until(
        () => {
          const event = events.find((e) => e.type === "terminal.exited" && e.id === id);
          return event?.type === "terminal.exited" ? event.exitCode : undefined;
        },
        timeoutMs,
        `terminal ${id} to exit`,
      ),
    dispose: async () => {
      await Effect.runPromise(quiet(Scope.close(scope, Exit.void)));
      // Let the reader drain what the shutdown published, then stop it.
      await Bun.sleep(20);
      await Effect.runPromise(Fiber.interrupt(reader));
      await Effect.runPromise(Scope.close(subscriptionScope, Exit.void));
    },
  };
}
