/**
 * `events.subscribe({fromSeq})` (docs/contracts/ade-rpc.md §Eventos): the durable events of the log
 * after `fromSeq`, then the live ones, with no gap and no duplicate between the two.
 *
 * The trick is the order: subscribe to the live channel first (it starts buffering), then read the
 * log in pages. A durable event committed before the read shows up in the log and again in the
 * buffer, so live events with `seq` up to the last one read are skipped. One committed after the read
 * is only in the buffer. Ephemeral events (`seq: null`) are never skipped and never replayed.
 */
import type { AdeEvent } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { EventStoreShape, StoredEvent } from "../persistence/EventStore.ts";
import type { LiveEvent, ProjectEventsShape } from "../project/ProjectEvents.ts";

/** Events read from the log per query while replaying. */
export const REPLAY_PAGE_SIZE = 500;

const fromStored = (event: StoredEvent): AdeEvent => ({
  seq: event.seq,
  at: event.at,
  type: event.type,
  payload: event.payload,
});

const fromLive = (event: LiveEvent): AdeEvent => ({
  seq: event.seq,
  at: event.at,
  type: event.type,
  payload: event.payload,
});

export interface EventFeedOptions {
  readonly pageSize?: number;
}

/**
 * The stream behind `events.subscribe`. Without `fromSeq`, only live events. A failure to read the
 * log is a defect: the client sees the stream end with an error and subscribes again.
 */
export const subscribeFrom = (
  store: Pick<EventStoreShape, "readFrom">,
  live: Pick<ProjectEventsShape, "subscribe">,
  fromSeq: number | undefined,
  options: EventFeedOptions = {},
): Stream.Stream<AdeEvent> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // Live first: from here on every published event is buffered for this subscriber.
      const subscription = yield* live.subscribe;
      const liveEvents = (sentUpTo: () => number) =>
        Stream.fromSubscription(subscription).pipe(
          Stream.filter((event) => event.seq === null || event.seq > sentUpTo()),
          Stream.map(fromLive),
        );
      if (fromSeq === undefined) return liveEvents(() => 0);

      const pageSize = Math.max(1, options.pageSize ?? REPLAY_PAGE_SIZE);
      let lastReplayed = Math.max(0, fromSeq);
      const replay = Stream.paginate(lastReplayed, (after: number) =>
        store.readFrom(after, { limit: pageSize }).pipe(
          Effect.orDie,
          Effect.map((page) => {
            const last = page.at(-1);
            if (last !== undefined) lastReplayed = last.seq;
            const next = page.length < pageSize || last === undefined ? Option.none<number>() : Option.some(last.seq);
            return [page.map(fromStored), next] as const;
          }),
        ),
      );
      // `lastReplayed` is final once the replay ends, which is before the first live event is pulled.
      return Stream.concat(
        replay,
        liveEvents(() => lastReplayed),
      );
    }),
  );
