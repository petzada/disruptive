/**
 * Thread life cycle (issue 1.2.3, spec m1/02 §Ciclo de vida): `threads.cleanup`, what the automatic
 * cleanup after a merge knows about the thread.
 * - `NULL`: nothing yet;
 * - `notified`: the PR was merged but there were local changes; the card "PR mergeada; há mudanças
 *   locais" was shown once (it is not shown again);
 * - `kept`: the user chose "Manter", or archived the thread keeping its worktree. The cleanup and the
 *   sweep of orphan worktrees leave the worktree alone.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads ADD COLUMN cleanup TEXT CHECK (cleanup IS NULL OR cleanup IN ('notified', 'kept'))`;
});
