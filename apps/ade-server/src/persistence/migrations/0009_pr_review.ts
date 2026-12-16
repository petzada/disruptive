import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads ADD COLUMN review_pr_number INTEGER CHECK(review_pr_number > 0)`;
  yield* sql`ALTER TABLE threads ADD COLUMN review_pr_repo TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN review_bot_id TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN keep_local_branch INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE INDEX threads_review ON threads(review_pr_repo,review_pr_number) WHERE review_pr_number IS NOT NULL`;
});
