/**
 * PR watch (issue 1.7.3, spec m1/07 §CI e reviews de volta ao agente): the last state read from
 * GitHub for the PR of each thread.
 *
 * - `status`: the last `PrStatus` (JSON), plus the reviews and review comments read (`reviews`,
 *   `comments`), so `pr.fixFailures` and `pr.status` work without asking GitHub again;
 * - `seen_review_id` / `seen_comment_id`: the highest review and review comment ids already
 *   announced (`pr.updated` with `notify`), so a restart never notifies them twice;
 * - `sent_review_id` / `sent_comment_id`: the highest ids already sent to the agent by "Corrigir";
 * - `next_at`: when the next read is due (60 s, or later after an error or a rate limit);
 * - `failures`: consecutive failed reads (exponential backoff).
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pr_watch (
      thread_id TEXT PRIMARY KEY REFERENCES threads (id) ON DELETE CASCADE,
      pr_number INTEGER NOT NULL,
      status TEXT CHECK (status IS NULL OR json_valid(status)),
      reviews TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reviews)),
      comments TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(comments)),
      seen_review_id INTEGER NOT NULL DEFAULT 0,
      seen_comment_id INTEGER NOT NULL DEFAULT 0,
      sent_review_id INTEGER NOT NULL DEFAULT 0,
      sent_comment_id INTEGER NOT NULL DEFAULT 0,
      next_at TEXT NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      updated_at TEXT NOT NULL
    )
  `;
});
