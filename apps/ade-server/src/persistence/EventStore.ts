/**
 * Append-only event log (`events` table), the source of `events.subscribe`.
 * Each event gets a growing `seq`; clients keep the last one they saw and read from it on reconnect.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

export interface NewEvent {
  readonly type: string;
  /** Id of the project, thread, etc. the event belongs to, when there is one. */
  readonly aggregateId?: string | undefined;
  /** Any JSON value. */
  readonly payload: unknown;
}

export interface StoredEvent {
  readonly seq: number;
  /** ISO 8601 UTC. */
  readonly at: string;
  readonly type: string;
  readonly aggregateId: string | null;
  readonly payload: unknown;
}

export class EventStoreError extends Data.TaggedError("EventStoreError")<{
  readonly operation: "append" | "read";
  readonly cause: unknown;
}> {
  override get message(): string {
    return `event store ${this.operation} failed`;
  }
}

export interface EventStoreShape {
  /** Appends the events in one transaction and returns them with their `seq`, in order. */
  readonly append: (events: ReadonlyArray<NewEvent>) => Effect.Effect<ReadonlyArray<StoredEvent>, EventStoreError>;
  /** Events with `seq > afterSeq`, oldest first. `readFrom(0)` reads from the start. */
  readonly readFrom: (
    afterSeq: number,
    options?: { readonly limit?: number },
  ) => Effect.Effect<ReadonlyArray<StoredEvent>, EventStoreError>;
  /** Highest `seq` so far, or 0 when the log is empty. */
  readonly latestSeq: Effect.Effect<number, EventStoreError>;
}

export class EventStore extends Context.Service<EventStore, EventStoreShape>()("disruptive/ade/EventStore") {}

interface EventRow {
  readonly seq: number;
  readonly at: string;
  readonly type: string;
  readonly aggregate_id: string | null;
  readonly payload: string;
}

const toStoredEvent = (row: EventRow): StoredEvent => ({
  seq: row.seq,
  at: row.at,
  type: row.type,
  aggregateId: row.aggregate_id,
  payload: JSON.parse(row.payload),
});

/** Above this, a read is split into pages by the caller. */
const DEFAULT_READ_LIMIT = 1000;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const append: EventStoreShape["append"] = (events) =>
    Effect.gen(function* () {
      const at = new Date(yield* Clock.currentTimeMillis).toISOString();
      const stored: Array<StoredEvent> = [];
      for (const event of events) {
        const payload = JSON.stringify(event.payload ?? null);
        const aggregateId = event.aggregateId ?? null;
        const rows = yield* sql<{ readonly seq: number }>`
          INSERT INTO events (at, type, aggregate_id, payload)
          VALUES (${at}, ${event.type}, ${aggregateId}, ${payload})
          RETURNING seq
        `;
        const seq = rows[0]?.seq;
        if (seq === undefined) return yield* Effect.die(new Error("INSERT ... RETURNING returned no row"));
        stored.push({ seq, at, type: event.type, aggregateId, payload: JSON.parse(payload) });
      }
      return stored;
    }).pipe(
      sql.withTransaction,
      Effect.mapError((cause) => new EventStoreError({ operation: "append", cause })),
      Effect.withSpan("EventStore.append"),
    );

  const readFrom: EventStoreShape["readFrom"] = (afterSeq, options) =>
    sql<EventRow>`
      SELECT seq, at, type, aggregate_id, payload FROM events
      WHERE seq > ${afterSeq}
      ORDER BY seq ASC
      LIMIT ${options?.limit ?? DEFAULT_READ_LIMIT}
    `.pipe(
      Effect.map((rows) => rows.map(toStoredEvent)),
      Effect.mapError((cause) => new EventStoreError({ operation: "read", cause })),
    );

  const latestSeq = sql<{ readonly seq: number | null }>`SELECT MAX(seq) AS seq FROM events`.pipe(
    Effect.map((rows) => rows[0]?.seq ?? 0),
    Effect.mapError((cause) => new EventStoreError({ operation: "read", cause })),
  );

  return EventStore.of({ append, readFrom, latestSeq });
});

export const layer: Layer.Layer<EventStore, never, SqlClient.SqlClient> = Layer.effect(EventStore, make);
