import { describe, expect, test } from "bun:test";

import type { AdeEvent } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Stream from "effect/Stream";

import { EventStore, layer as EventStoreLayer, type EventStoreShape } from "../persistence/EventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ProjectEvents, layer as ProjectEventsLayer } from "../project/ProjectEvents.ts";
import { subscribeFrom } from "./EventFeed.ts";

const run = <A, E>(effect: Effect.Effect<A, E, EventStore | ProjectEvents>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Layer.mergeAll(EventStoreLayer.pipe(Layer.provide(Sqlite.layerMemory)), ProjectEventsLayer)),
      Effect.provideService(References.MinimumLogLevel, "Warn"),
    ),
  );

/** Appends one durable event and broadcasts it, like `ProjectService` does after its transaction. */
const emit = (type: string, payload: unknown) =>
  Effect.gen(function* () {
    const store = yield* EventStore;
    const live = yield* ProjectEvents;
    const [stored] = yield* store.append([{ type, payload }]);
    if (stored === undefined) return yield* Effect.die(new Error("nothing appended"));
    yield* live.publish(stored);
    return stored.seq;
  });

const describeEvent = (event: AdeEvent) => `${event.seq ?? "-"}:${event.type}`;

/** Collects `count` events of the stream in a fiber; returns the fiber to join later. */
const collect = (stream: Stream.Stream<AdeEvent>, count: number) =>
  Stream.runCollect(Stream.take(stream, count)).pipe(
    Effect.map((events) => Array.from(events, describeEvent)),
    Effect.forkChild,
  );

describe("events.subscribe", () => {
  test("replays the log after fromSeq, then follows live events (durable and ephemeral)", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* EventStore;
        const live = yield* ProjectEvents;
        yield* emit("project.added", { n: 1 });
        yield* emit("project.updated", { n: 2 });
        yield* emit("project.updated", { n: 3 });

        const fiber = yield* collect(subscribeFrom(store, live, 1), 5);
        yield* Effect.yieldNow;
        yield* emit("thread.created", { n: 4 });
        yield* live.publishCloneProgress({ repo: "petzada/x", percent: 50, phase: "receiving" });
        yield* live.publishEphemeral("message.delta", { threadId: "t", messageId: "m", partIndex: 0, textDelta: "oi" });
        return yield* Fiber.join(fiber);
      }),
    );
    expect(seen).toEqual([
      "2:project.updated",
      "3:project.updated",
      "4:thread.created",
      "-:clone.progress",
      "-:message.delta",
    ]);
  });

  test("an event committed while the log is read comes once, not twice and not lost", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* EventStore;
        const live = yield* ProjectEvents;
        yield* emit("project.added", { n: 1 });

        // Another writer commits right before the first page is read (it lands in the log and in
        // the live buffer) and again right after it (live only).
        let reads = 0;
        const racing: Pick<EventStoreShape, "readFrom"> = {
          readFrom: (after, options) =>
            Effect.gen(function* () {
              reads += 1;
              if (reads === 1) yield* emit("project.updated", { during: "before-read" });
              const page = yield* store.readFrom(after, options);
              if (reads === 1) yield* emit("project.updated", { during: "after-read" });
              return page;
            }).pipe(Effect.provideService(EventStore, store), Effect.provideService(ProjectEvents, live)),
        };

        const fiber = yield* collect(subscribeFrom(racing, live, 0), 4);
        yield* Effect.yieldNow;
        yield* emit("thread.created", { n: 4 });
        return yield* Fiber.join(fiber);
      }),
    );
    expect(seen).toEqual(["1:project.added", "2:project.updated", "3:project.updated", "4:thread.created"]);
  });

  test("replays in pages when the log is longer than one page", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* EventStore;
        const live = yield* ProjectEvents;
        for (let n = 1; n <= 7; n++) yield* emit("project.updated", { n });
        const fiber = yield* collect(subscribeFrom(store, live, 0, { pageSize: 3 }), 8);
        yield* Effect.yieldNow;
        yield* emit("project.removed", { id: "p" });
        return yield* Fiber.join(fiber);
      }),
    );
    expect(seen).toEqual([
      "1:project.updated",
      "2:project.updated",
      "3:project.updated",
      "4:project.updated",
      "5:project.updated",
      "6:project.updated",
      "7:project.updated",
      "8:project.removed",
    ]);
  });

  test("without fromSeq, only live events (nothing replayed)", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* EventStore;
        const live = yield* ProjectEvents;
        yield* emit("project.added", { n: 1 });
        const fiber = yield* collect(subscribeFrom(store, live, undefined), 1);
        yield* Effect.yieldNow;
        yield* emit("project.updated", { n: 2 });
        return yield* Fiber.join(fiber);
      }),
    );
    expect(seen).toEqual(["2:project.updated"]);
  });

  test("a client that reconnects with the last seq it saw gets exactly what it missed", async () => {
    const result = await run(
      Effect.gen(function* () {
        const store = yield* EventStore;
        const live = yield* ProjectEvents;

        // First connection: live only, sees seq 1 and 2.
        const first = yield* collect(subscribeFrom(store, live, undefined), 2);
        yield* Effect.yieldNow;
        yield* emit("project.added", { n: 1 });
        yield* emit("project.updated", { n: 2 });
        const firstSeen = yield* Fiber.join(first);

        // Disconnected: two durable events and one ephemeral happen meanwhile.
        yield* emit("project.updated", { n: 3 });
        yield* live.publishCloneProgress({ repo: "petzada/x", percent: 10, phase: "counting" });
        yield* emit("thread.created", { n: 4 });

        // Reconnects with fromSeq = 2.
        const second = yield* collect(subscribeFrom(store, live, 2), 3);
        yield* Effect.yieldNow;
        yield* emit("thread.updated", { n: 5 });
        return { firstSeen, secondSeen: yield* Fiber.join(second) };
      }),
    );
    expect(result.firstSeen).toEqual(["1:project.added", "2:project.updated"]);
    expect(result.secondSeen).toEqual(["3:project.updated", "4:thread.created", "5:thread.updated"]);
  });
});
