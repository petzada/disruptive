import { describe, expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";

import { EventStore, layer } from "./EventStore.ts";
import * as Sqlite from "./Sqlite.ts";

const run = <A, E>(effect: Effect.Effect<A, E, EventStore>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(layer.pipe(Layer.provide(Sqlite.layerMemory))),
      Effect.provideService(References.MinimumLogLevel, "Warn"),
    ),
  );

describe("EventStore", () => {
  test("an empty log has latestSeq 0 and reads nothing", async () => {
    const result = await run(
      Effect.gen(function* () {
        const store = yield* EventStore;
        return { latest: yield* store.latestSeq, events: yield* store.readFrom(0) };
      }),
    );
    expect(result).toEqual({ latest: 0, events: [] });
  });

  test("append assigns growing seq and keeps the payload as JSON", async () => {
    const result = await run(
      Effect.gen(function* () {
        const store = yield* EventStore;
        const first = yield* store.append([
          { type: "project.updated", aggregateId: "p1", payload: { project: { id: "p1", name: "a" } } },
          { type: "notification", payload: { level: "info" } },
        ]);
        const second = yield* store.append([{ type: "thread.updated", aggregateId: "t1", payload: [1, "dois"] }]);
        return { first, second, latest: yield* store.latestSeq, all: yield* store.readFrom(0) };
      }),
    );
    expect(result.first.map((event) => event.seq)).toEqual([1, 2]);
    expect(result.second[0]?.seq).toBe(3);
    expect(result.latest).toBe(3);
    expect(result.all).toEqual([...result.first, ...result.second]);
    expect(result.all[1]?.aggregateId).toBeNull();
    expect(result.all[2]?.payload).toEqual([1, "dois"]);
    expect(result.all[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  test("readFrom returns only events after the given seq, up to the limit", async () => {
    const result = await run(
      Effect.gen(function* () {
        const store = yield* EventStore;
        yield* store.append(Array.from({ length: 5 }, (_, i) => ({ type: "e", payload: i })));
        return {
          after3: yield* store.readFrom(3),
          limited: yield* store.readFrom(1, { limit: 2 }),
          afterLast: yield* store.readFrom(5),
        };
      }),
    );
    expect(result.after3.map((event) => event.seq)).toEqual([4, 5]);
    expect(result.limited.map((event) => event.seq)).toEqual([2, 3]);
    expect(result.afterLast).toEqual([]);
  });

  test("a failed batch appends nothing", async () => {
    const result = await run(
      Effect.gen(function* () {
        const store = yield* EventStore;
        const failed = yield* Effect.result(
          store.append([
            { type: "ok", payload: 1 },
            // `type` is NOT NULL: the second insert fails and the transaction rolls back.
            { type: null as unknown as string, payload: 2 },
          ]),
        );
        return { failed, latest: yield* store.latestSeq };
      }),
    );
    expect(result.failed._tag).toBe("Failure");
    expect(result.latest).toBe(0);
  });
});
