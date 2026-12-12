/**
 * Numbered migrations in `./migrations/<id>_<name>.ts`, applied in order inside one transaction.
 * Imported statically (not read from disk) so they ship inside the compiled sidecar.
 *
 * Applied ids are recorded in the `schema_migrations` table: running twice applies nothing new.
 */
import * as Migrator from "effect/sql/Migrator";

import Migration0001 from "./migrations/0001_init.ts";
import Migration0002 from "./migrations/0002_projects_state.ts";

/** Control table of the applied migrations. */
export const MIGRATIONS_TABLE = "schema_migrations";

/** Every migration, keyed `<id>_<name>`. Add new ones at the end, never renumber. */
export const migrations = {
  "1_init": Migration0001,
  "2_projects_state": Migration0002,
};

const migrator = Migrator.make({});

/** Applies the pending migrations. Returns the `[id, name]` of the ones it applied. */
export const runMigrations = migrator({
  loader: Migrator.fromRecord(migrations),
  table: MIGRATIONS_TABLE,
});
