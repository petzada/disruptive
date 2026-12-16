/**
 * Numbered migrations in `./migrations/<id>_<name>.ts`, applied in order inside one transaction.
 * Imported statically (not read from disk) so they ship inside the compiled sidecar.
 *
 * Applied ids are recorded in the `schema_migrations` table: running twice applies nothing new.
 */
import * as Migrator from "effect/sql/Migrator";

import Migration0001 from "./migrations/0001_init.ts";
import Migration0002 from "./migrations/0002_projects_state.ts";
import Migration0003 from "./migrations/0003_threads_slug.ts";
import Migration0004 from "./migrations/0004_agent_turns.ts";
import Migration0005 from "./migrations/0005_thread_queue.ts";
import Migration0006 from "./migrations/0006_thread_setup.ts";
import Migration0007 from "./migrations/0007_pr_watch.ts";
import Migration0008 from "./migrations/0008_thread_cleanup.ts";
import Migration0009 from "./migrations/0009_pr_review.ts";

/** Control table of the applied migrations. */
export const MIGRATIONS_TABLE = "schema_migrations";

/** Every migration, keyed `<id>_<name>`. Add new ones at the end, never renumber. */
export const migrations = {
  "1_init": Migration0001,
  "2_projects_state": Migration0002,
  "3_threads_slug": Migration0003,
  "4_agent_turns": Migration0004,
  "5_thread_queue": Migration0005,
  "6_thread_setup": Migration0006,
  "7_pr_watch": Migration0007,
  "8_thread_cleanup": Migration0008,
  "9_pr_review": Migration0009,
};

const migrator = Migrator.make({});

/** Applies the pending migrations. Returns the `[id, name]` of the ones it applied. */
export const runMigrations = migrator({
  loader: Migrator.fromRecord(migrations),
  table: MIGRATIONS_TABLE,
});
