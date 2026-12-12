/**
 * Agent turns (issue 1.3.1, spec m1/03):
 * - `approvals` gets the `question` kind and the request details (turn, tool, input, questions,
 *   answers). Nothing wrote to that table before this migration, so it is recreated (SQLite cannot
 *   change a CHECK in place);
 * - `messages.usage`: tokens, cost and duration of the turn, on its assistant message (JSON).
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE approvals`;
  yield* sql`
    CREATE TABLE approvals (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
      turn_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('tool', 'command', 'file-write', 'other', 'question')),
      summary TEXT NOT NULL,
      detail TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
      tool_name TEXT,
      input TEXT CHECK (input IS NULL OR json_valid(input)),
      questions TEXT CHECK (questions IS NULL OR json_valid(questions)),
      answers TEXT CHECK (answers IS NULL OR json_valid(answers)),
      can_remember INTEGER NOT NULL DEFAULT 1 CHECK (can_remember IN (0, 1)),
      created_at TEXT NOT NULL,
      decided_at TEXT
    )
  `;
  yield* sql`CREATE INDEX approvals_thread_status ON approvals (thread_id, status)`;
  yield* sql`ALTER TABLE messages ADD COLUMN usage TEXT CHECK (usage IS NULL OR json_valid(usage))`;
});
