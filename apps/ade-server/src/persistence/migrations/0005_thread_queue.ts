/**
 * Thread queue (issue 1.4.4, spec m1/04 §Fila):
 * - `queued_messages.position`: the order of the queue, which the user can change (`queue.reorder`).
 *   Existing items are numbered by `created_at`, as they were read until now;
 * - `threads.queue_paused`: why the queue of the thread is paused (`user`, `error`, `approval`,
 *   `interrupted`), or `NULL` when it runs.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE queued_messages ADD COLUMN position INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    UPDATE queued_messages SET position = (
      SELECT COUNT(*) FROM queued_messages AS other
      WHERE other.thread_id = queued_messages.thread_id
        AND (other.created_at < queued_messages.created_at
          OR (other.created_at = queued_messages.created_at AND other.rowid <= queued_messages.rowid))
    )
  `;
  yield* sql`CREATE INDEX queued_messages_thread_position ON queued_messages (thread_id, position)`;
  yield* sql`
    ALTER TABLE threads ADD COLUMN queue_paused TEXT
      CHECK (queue_paused IS NULL OR queue_paused IN ('user', 'error', 'approval', 'interrupted'))
  `;
});
