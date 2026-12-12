/**
 * Worktree setup (issue 1.2.2, spec m1/02 §Criação items 7–8):
 * - `threads.setup`: state of the setup (`ThreadSetup`, JSON);
 * - `threads.setup_output`: the last 64 KB of its output (only in `thread.get`, not in every event);
 * - `threads.setup_pending`: the first message, held until the setup ends (`Part[]`, JSON).
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads ADD COLUMN setup TEXT CHECK (setup IS NULL OR json_valid(setup))`;
  yield* sql`ALTER TABLE threads ADD COLUMN setup_output TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN setup_pending TEXT CHECK (setup_pending IS NULL OR json_valid(setup_pending))`;
});
