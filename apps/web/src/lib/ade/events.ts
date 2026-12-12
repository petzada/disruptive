/**
 * Follows `events.subscribe` (docs/contracts/ade-rpc.md §Eventos) across reconnections, without UI.
 *
 * - Every time the connection opens, it subscribes again. With a cursor (the highest `seq` seen so
 *   far) it asks for `{fromSeq}` and the server replays what was missed; nothing else to do.
 * - Without a cursor (first connection, or no durable event seen yet) it subscribes live only and
 *   calls `resync()` to load a snapshot (`project.list`, `thread.list`...). Events that arrive while
 *   the snapshot loads are held and delivered after it, in order, so nothing is lost in between.
 * - A durable event at or below the cursor is a duplicate and is dropped.
 * - `resyncOnReconnect`: every connection loads the snapshot again (live only, no `fromSeq`). For a
 *   view whose snapshot is cheap and whose live feed is not all durable (the timeline of a thread:
 *   `message.delta` is never replayed), so what was missed while offline comes back with it.
 */
import type { AdeEvent } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/** How an event reached `onEvent`. */
export interface EventDelivery {
  /** True when it arrived while the snapshot was loading and was held until it was in. */
  readonly held: boolean;
}

export interface FollowEventsOptions {
  /** Called with every event, in order. */
  readonly onEvent: (event: AdeEvent, delivery: EventDelivery) => void;
  /** Loads the snapshot when there is no cursor to replay from. A rejection retries the subscription. */
  readonly resync: () => Promise<void>;
  /** Wait before subscribing again after the stream ended while the socket is still open. Default 1 s. */
  readonly retryMs?: number;
  /** Load the snapshot on every connection instead of replaying from the cursor. Default false. */
  readonly resyncOnReconnect?: boolean;
}

export interface EventFollower {
  /** Highest durable `seq` delivered, or `undefined` before the first one. */
  readonly lastSeq: () => number | undefined;
  readonly stop: () => void;
}

type Subscribable = Pick<AdeClient, "client" | "state">;

export function followEvents(client: Subscribable, options: FollowEventsOptions): EventFollower {
  let lastSeq: number | undefined;
  let stopped = false;
  let running: AbortController | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const retryMs = options.retryMs ?? 1000;

  const deliver = (event: AdeEvent, held: boolean) => {
    if (event.seq !== null) {
      if (lastSeq !== undefined && event.seq <= lastSeq) return;
      lastSeq = event.seq;
    }
    options.onEvent(event, { held });
  };

  const start = () => {
    if (stopped || running !== undefined) return;
    const abort = new AbortController();
    running = abort;
    const fromSeq = options.resyncOnReconnect === true ? undefined : lastSeq;
    // Without a cursor, hold the events until the snapshot is in.
    let held: AdeEvent[] | undefined = fromSeq === undefined ? [] : undefined;
    const receive = (event: AdeEvent) => {
      if (abort.signal.aborted) return;
      if (held !== undefined) held.push(event);
      else deliver(event, false);
    };

    const subscription = Effect.flatMap(client.client, (rpc) =>
      Stream.runForEach(rpc["events.subscribe"](fromSeq === undefined ? {} : { fromSeq }), (event) =>
        Effect.sync(() => receive(event)),
      ),
    );
    const finished = Effect.runPromiseExit(subscription, { signal: abort.signal });

    if (held !== undefined) {
      // On a later tick: `start` may run while a component is still being created.
      Promise.resolve()
        .then(() => (abort.signal.aborted ? undefined : options.resync()))
        .then(
          () => {
            if (abort.signal.aborted) return;
            const pending = held ?? [];
            held = undefined;
            for (const event of pending) deliver(event, true);
          },
          () => abort.abort(),
        );
    }

    void finished.then(() => {
      if (running === abort) running = undefined;
      if (stopped) return;
      // The socket is still open (the server ended the stream, or the snapshot failed): try again soon.
      // When it dropped instead, the next "open" subscribes again.
      if (client.state.get() === "open") {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(start, retryMs);
      }
    });
  };

  const stopState = client.state.subscribe((state) => {
    if (state === "open") start();
  });
  // Also while the first dial is in progress: `client.client` waits for it.
  start();

  return {
    lastSeq: () => lastSeq,
    stop: () => {
      stopped = true;
      stopState();
      clearTimeout(retryTimer);
      running?.abort();
      running = undefined;
    },
  };
}
