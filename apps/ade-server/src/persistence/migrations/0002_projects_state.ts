/**
 * State of `projects` that the contract does not expose:
 * - `path_key`: the path normalized for comparison (case-insensitive with `\` on Windows), unique, so
 *   the same folder is never added twice;
 * - `pinned_at`: when the project was pinned, for "pinned first, in the order they were pinned";
 * - `auto_collapsed_activity_at`: the `last_activity_at` the 7-day auto-collapse already acted on, so
 *   a project the user expands again does not collapse until there is new activity.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE projects ADD COLUMN path_key TEXT`;
  yield* sql`UPDATE projects SET path_key = path`;
  yield* sql`CREATE UNIQUE INDEX projects_path_key ON projects (path_key)`;
  yield* sql`ALTER TABLE projects ADD COLUMN pinned_at TEXT`;
  yield* sql`ALTER TABLE projects ADD COLUMN auto_collapsed_activity_at TEXT`;
});
