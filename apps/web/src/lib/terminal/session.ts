/**
 * The wire side of the terminal panel, without UI (docs/contracts/ade-rpc.md §Terminal).
 *
 * - `followTerminals`: on every connection it subscribes to `terminal.subscribe` (a
 *   `terminal.snapshot` with the recent output of each terminal, then the live stream) and then
 *   reads `terminal.list`, so a reloaded page or a dropped socket finds its tabs, and their output,
 *   again. Output that arrives while the list loads is delivered as it comes (the router buffers it
 *   until a surface attaches).
 * - `createOutputRouter`: output is high-volume, so it never goes through the Solid store. Each
 *   mounted terminal surface attaches a sink; output for a terminal without one waits in a capped
 *   buffer until it attaches.
 */
import type { Terminal, TerminalEvent } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

type Subscribable = Pick<AdeClient, "client" | "state" | "run">;

export interface FollowTerminalsOptions {
  readonly onEvent: (event: TerminalEvent) => void;
  /** The open terminals, after each (re)subscription. */
  readonly onList: (terminals: ReadonlyArray<Terminal>) => void;
  /** Wait before subscribing again after the stream ended while the socket is still open. Default 1 s. */
  readonly retryMs?: number;
}

export interface TerminalFollower {
  readonly stop: () => void;
}

export function followTerminals(client: Subscribable, options: FollowTerminalsOptions): TerminalFollower {
  let stopped = false;
  let running: AbortController | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const retryMs = options.retryMs ?? 1000;

  const start = () => {
    if (stopped || running !== undefined) return;
    const abort = new AbortController();
    running = abort;

    const subscription = Effect.flatMap(client.client, (rpc) =>
      Stream.runForEach(rpc["terminal.subscribe"]({}), (event) =>
        Effect.sync(() => {
          if (!abort.signal.aborted) options.onEvent(event);
        }),
      ),
    );
    const finished = Effect.runPromiseExit(subscription, { signal: abort.signal });

    // Subscribe first, list second: an exit between the two is then never missed (the list
    // already shows it, or the stream delivers it).
    void Promise.resolve()
      .then(() => (abort.signal.aborted ? undefined : client.run((rpc) => rpc["terminal.list"]({}))))
      .then(
        (terminals) => {
          if (terminals !== undefined && !abort.signal.aborted) options.onList(terminals);
        },
        () => abort.abort(),
      );

    void finished.then(() => {
      if (running === abort) running = undefined;
      if (stopped) return;
      if (client.state.get() === "open") {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(start, retryMs);
      }
    });
  };

  const stopState = client.state.subscribe((state) => {
    if (state === "open") start();
    else {
      running?.abort();
      running = undefined;
    }
  });
  start();

  return {
    stop: () => {
      stopped = true;
      stopState();
      clearTimeout(retryTimer);
      running?.abort();
      running = undefined;
    },
  };
}

export type OutputSink = (data: string) => void;

export interface OutputRouter {
  /** Hands `data` to the terminal's sink, or buffers it until one attaches. */
  readonly deliver: (id: string, data: string) => void;
  /**
   * The server's recent output of a terminal (`terminal.snapshot`): it replaces what was buffered,
   * and a mounted surface is reset first (`ESC c`) so a reconnection does not show it twice.
   */
  readonly snapshot: (id: string, data: string) => void;
  /** Attaches the sink of a mounted terminal; buffered output is flushed into it first. Returns the detach. */
  readonly attach: (id: string, sink: OutputSink) => () => void;
  /** Drops the buffer and the sink of a closed terminal. */
  readonly forget: (id: string) => void;
}

/** Most output kept for a terminal that has no surface yet (characters). */
export const OUTPUT_BUFFER_LIMIT = 1_000_000;

/** RIS (full reset): clears the screen and the scrollback before a snapshot is written again. */
export const TERMINAL_RESET = "\x1bc";

export function createOutputRouter(limit = OUTPUT_BUFFER_LIMIT): OutputRouter {
  const sinks = new Map<string, OutputSink>();
  const buffers = new Map<string, string>();
  return {
    deliver: (id, data) => {
      const sink = sinks.get(id);
      if (sink !== undefined) {
        sink(data);
        return;
      }
      const next = (buffers.get(id) ?? "") + data;
      buffers.set(id, next.length > limit ? next.slice(next.length - limit) : next);
    },
    snapshot: (id, data) => {
      const sink = sinks.get(id);
      if (sink !== undefined) {
        sink(TERMINAL_RESET + data);
        return;
      }
      buffers.set(id, data.length > limit ? data.slice(data.length - limit) : data);
    },
    attach: (id, sink) => {
      sinks.set(id, sink);
      const pending = buffers.get(id);
      buffers.delete(id);
      if (pending !== undefined && pending.length > 0) sink(pending);
      return () => {
        if (sinks.get(id) === sink) sinks.delete(id);
      };
    },
    forget: (id) => {
      sinks.delete(id);
      buffers.delete(id);
    },
  };
}
