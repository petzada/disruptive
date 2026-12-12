/**
 * A thread slug is unique in its project (spec m1/02 §Criação item 3): it names the branch
 * `dsr/<slug>` and the worktree folder. The service picks a free one; the index is the last guard.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE UNIQUE INDEX threads_project_slug ON threads (project_id, slug)`;
});
