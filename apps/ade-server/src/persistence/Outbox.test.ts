import { describe, expect, test } from "bun:test";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";

import { exponentialBackoff, layer, Outbox } from "./Outbox.ts";
import * as Sqlite from "./Sqlite.ts";

const START = Date.parse("2026-06-01T12:00:00.000Z");

/** Runs against a fresh in-memory database, with a test clock set to START. */
const run = <A, E>(effect: Effect.Effect<A, E, Outbox>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      return yield* effect;
    }).pipe(
      Effect.provide(layer.pipe(Layer.provide(Sqlite.layerMemory))),
      Effect.provideService(References.MinimumLogLevel, "Warn"),
      Effect.provide(TestClock.layer()),
    ),
  );

describe("Outbox", () => {
  test("enqueue then claimDue returns the item once, counting the attempt", async () => {
    const result = await run(
      Effect.gen(function* () {
        const outbox = yield* Outbox;
        const item = yield* outbox.enqueue({ kind: "worktree.cleanup", payload: { path: "C:/x" } });
        const claimed = yield* outbox.claimDue();
        const again = yield* outbox.claimDue();
        return { item, claimed, again };
      }),
    );
    expect(result.item.attempts).toBe(0);
    expect(result.item.nextAt).toBe(new Date(START).toISOString());
    expect(result.claimed).toHaveLength(1);
    expect(result.claimed[0]?.id).toBe(result.item.id);
    expect(result.claimed[0]?.attempts).toBe(1);
    expect(result.claimed[0]?.payload).toEqual({ path: "C:/x" });
    // Leased: not due again right away.
    expect(result.again).toEqual([]);
  });

  test("a delayed item is not due before its time", async () => {
    const result = await run(
      Effect.gen(function* () {
        const outbox = yield* Outbox;
        yield* outbox.enqueue({ kind: "pr.poll", payload: null, delay: "60 seconds" });
        const early = yield* outbox.claimDue();
        yield* TestClock.adjust("60 seconds");
        const due = yield* outbox.claimDue();
        return { early, due };
      }),
    );
    expect(result.early).toEqual([]);
    expect(result.due).toHaveLength(1);
  });

  test("markDone removes the item from future claims", async () => {
    const result = await run(
      Effect.gen(function* () {
        const outbox = yield* Outbox;
        const item = yield* outbox.enqueue({ kind: "k", payload: 1 });
        yield* outbox.claimDue({ lease: "1 second" });
        yield* outbox.markDone(item.id);
        yield* TestClock.adjust("1 hour");
        return yield* outbox.claimDue();
      }),
    );
    expect(result).toEqual([]);
  });

  test("markFailed records the error and retries after the backoff", async () => {
    const result = await run(
      Effect.gen(function* () {
        const outbox = yield* Outbox;
        const item = yield* outbox.enqueue({ kind: "k", payload: 1 });
        yield* outbox.claimDue();
        yield* outbox.markFailed(item.id, { error: "boom", backoff: () => "10 seconds" });
        const tooSoon = yield* outbox.claimDue();
        yield* TestClock.adjust("10 seconds");
        const retried = yield* outbox.claimDue();
        return { tooSoon, retried };
      }),
    );
    expect(result.tooSoon).toEqual([]);
    expect(result.retried).toHaveLength(1);
    expect(result.retried[0]?.attempts).toBe(2);
    expect(result.retried[0]?.lastError).toBe("boom");
  });

  test("the default backoff grows with the attempts", async () => {
    const result = await run(
      Effect.gen(function* () {
        const outbox = yield* Outbox;
        const item = yield* outbox.enqueue({ kind: "k", payload: 1 });
        const dueAfterOneSecond: Array<number> = [];
        for (let i = 0; i < 3; i++) {
          yield* TestClock.adjust("1 hour");
          yield* outbox.claimDue();
          yield* outbox.markFailed(item.id, { error: `fail ${i}` });
          yield* TestClock.adjust("1 second");
          dueAfterOneSecond.push((yield* outbox.claimDue()).length);
        }
        return dueAfterOneSecond;
      }),
    );
    // After 1 s: the first retry (1 s) is due, the next ones (2 s, 4 s) are not.
    expect(result).toEqual([1, 0, 0]);
  });

  test("exponentialBackoff doubles and caps at 10 minutes", () => {
    const millis = (attempts: number) => Duration.toMillis(exponentialBackoff(attempts));
    expect([0, 1, 2, 3, 20].map(millis)).toEqual([1000, 1000, 2000, 4000, 600_000]);
  });

  test("an expired lease makes the item due again", async () => {
    const result = await run(
      Effect.gen(function* () {
        const outbox = yield* Outbox;
        yield* outbox.enqueue({ kind: "k", payload: 1 });
        yield* outbox.claimDue({ lease: "30 seconds" });
        yield* TestClock.adjust("30 seconds");
        return yield* outbox.claimDue();
      }),
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.attempts).toBe(2);
  });

  test("claimDue respects the limit and claims the oldest first", async () => {
    const result = await run(
      Effect.gen(function* () {
        const outbox = yield* Outbox;
        for (const id of ["a", "b", "c"]) {
          yield* outbox.enqueue({ id, kind: "k", payload: id });
          yield* TestClock.adjust("1 millis");
        }
        return yield* outbox.claimDue({ limit: 2 });
      }),
    );
    expect(result.map((item) => item.id)).toEqual(["a", "b"]);
  });
});
