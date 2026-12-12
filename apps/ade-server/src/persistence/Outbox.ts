/**
 * Outbox of side effects with retries (`outbox` table): worktree cleanup, PR polling, etc.
 *
 * A worker calls `claimDue`, runs each item, then `markDone` or `markFailed`. Claiming pushes
 * `next_at` forward by a lease, so an item claimed by a process that died becomes due again.
 */
import { randomUUID } from "node:crypto";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

export interface OutboxItem {
  readonly id: string;
  readonly kind: string;
  readonly payload: unknown;
  /** Times it was claimed, counting the current claim. */
  readonly attempts: number;
  /** ISO 8601 UTC: when it is (or becomes again) due. */
  readonly nextAt: string;
  readonly doneAt: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
}

export class OutboxError extends Data.TaggedError("OutboxError")<{
  readonly operation: "enqueue" | "claim" | "markDone" | "markFailed";
  readonly cause: unknown;
}> {
  override get message(): string {
    return `outbox ${this.operation} failed`;
  }
}

/** Delay before the next attempt, given how many attempts were made so far (1 after the first). */
export type Backoff = (attempts: number) => Duration.Input;

/** 1 s, 2 s, 4 s… up to 10 min. */
export const exponentialBackoff: Backoff = (attempts) =>
  Duration.millis(Math.min(1000 * 2 ** Math.max(0, attempts - 1), 10 * 60 * 1000));

/** How long a claimed item stays hidden from other claims, by default. */
export const DEFAULT_LEASE: Duration.Input = "5 minutes";

export interface OutboxShape {
  readonly enqueue: (input: {
    readonly kind: string;
    /** Any JSON value. */
    readonly payload: unknown;
    /** Defaults to a random UUID. */
    readonly id?: string;
    /** Run no sooner than this from now. Defaults to now. */
    readonly delay?: Duration.Input;
  }) => Effect.Effect<OutboxItem, OutboxError>;
  /** Claims up to `limit` due items (oldest first), counting an attempt for each. */
  readonly claimDue: (options?: {
    readonly limit?: number;
    readonly lease?: Duration.Input;
  }) => Effect.Effect<ReadonlyArray<OutboxItem>, OutboxError>;
  /** Marks the item done; it is never claimed again. */
  readonly markDone: (id: string) => Effect.Effect<void, OutboxError>;
  /** Records the error and schedules the next attempt after `backoff(attempts)`. */
  readonly markFailed: (
    id: string,
    options: { readonly error: string; readonly backoff?: Backoff },
  ) => Effect.Effect<void, OutboxError>;
}

export class Outbox extends Context.Service<Outbox, OutboxShape>()("disruptive/ade/Outbox") {}

interface OutboxRow {
  readonly id: string;
  readonly kind: string;
  readonly payload: string;
  readonly attempts: number;
  readonly next_at: string;
  readonly done_at: string | null;
  readonly last_error: string | null;
  readonly created_at: string;
}

const toItem = (row: OutboxRow): OutboxItem => ({
  id: row.id,
  kind: row.kind,
  payload: JSON.parse(row.payload),
  attempts: row.attempts,
  nextAt: row.next_at,
  doneAt: row.done_at,
  lastError: row.last_error,
  createdAt: row.created_at,
});

const iso = (millis: number) => new Date(millis).toISOString();

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const enqueue: OutboxShape["enqueue"] = (input) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const id = input.id ?? randomUUID();
      const nextAt = iso(now + (input.delay === undefined ? 0 : Duration.toMillis(input.delay)));
      const rows = yield* sql<OutboxRow>`
        INSERT INTO outbox (id, kind, payload, attempts, next_at, created_at)
        VALUES (${id}, ${input.kind}, ${JSON.stringify(input.payload ?? null)}, 0, ${nextAt}, ${iso(now)})
        RETURNING *
      `;
      const row = rows[0];
      if (row === undefined) return yield* Effect.die(new Error("INSERT ... RETURNING returned no row"));
      return toItem(row);
    }).pipe(Effect.mapError((cause) => new OutboxError({ operation: "enqueue", cause })));

  const claimDue: OutboxShape["claimDue"] = (options) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const leaseUntil = iso(now + Duration.toMillis(options?.lease ?? DEFAULT_LEASE));
      const rows = yield* sql<OutboxRow>`
        UPDATE outbox
        SET attempts = attempts + 1, next_at = ${leaseUntil}
        WHERE id IN (
          SELECT id FROM outbox
          WHERE done_at IS NULL AND next_at <= ${iso(now)}
          ORDER BY next_at ASC, created_at ASC, id ASC
          LIMIT ${options?.limit ?? 10}
        )
        RETURNING *
      `;
      // RETURNING has no defined order.
      return rows.map(toItem).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    }).pipe(Effect.mapError((cause) => new OutboxError({ operation: "claim", cause })));

  const markDone: OutboxShape["markDone"] = (id) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`UPDATE outbox SET done_at = ${iso(now)}, last_error = NULL WHERE id = ${id} AND done_at IS NULL`;
    }).pipe(Effect.mapError((cause) => new OutboxError({ operation: "markDone", cause })));

  const markFailed: OutboxShape["markFailed"] = (id, options) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const rows = yield* sql<{ readonly attempts: number }>`
        SELECT attempts FROM outbox WHERE id = ${id} AND done_at IS NULL
      `;
      const attempts = rows[0]?.attempts;
      if (attempts === undefined) return;
      const delay = Duration.toMillis((options.backoff ?? exponentialBackoff)(attempts));
      yield* sql`
        UPDATE outbox SET next_at = ${iso(now + delay)}, last_error = ${options.error}
        WHERE id = ${id} AND done_at IS NULL
      `;
    }).pipe(
      sql.withTransaction,
      Effect.mapError((cause) => new OutboxError({ operation: "markFailed", cause })),
    );

  return Outbox.of({ enqueue, claimDue, markDone, markFailed });
});

export const layer: Layer.Layer<Outbox, never, SqlClient.SqlClient> = Layer.effect(Outbox, make);
