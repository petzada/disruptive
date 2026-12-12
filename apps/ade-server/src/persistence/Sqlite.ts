/**
 * The ADE database: SQLite through `bun:sqlite`, behind Effect's `SqlClient`
 * (`@effect/sql-sqlite-bun`). Opening it sets the pragmas and runs the pending migrations.
 *
 * File: `<dataDir>/ade.sqlite` (on Windows, `%LOCALAPPDATA%\disruptive\ade.sqlite`).
 */
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";

import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { SqlError, UnknownError } from "effect/sql/SqlError";

import { runMigrations } from "./Migrations.ts";

export const DATABASE_FILE = "ade.sqlite";

/** How long a write waits for another connection's lock before failing with SQLITE_BUSY. */
const BUSY_TIMEOUT = "5 seconds";

/** Database path inside the data directory. */
export const databasePath = (dataDir: string): string => join(dataDir, DATABASE_FILE);

/**
 * Pragmas and migrations. WAL and `busy_timeout` are set by the client when it opens the file;
 * `foreign_keys` must be set outside a transaction, so it comes before the migrations.
 */
const layerSetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    // With WAL, NORMAL syncs at checkpoints only: an app crash loses nothing.
    yield* sql`PRAGMA synchronous = NORMAL`;
    yield* sql`PRAGMA temp_store = MEMORY`;
    const applied = yield* runMigrations;
    if (applied.length > 0) {
      yield* Effect.logInfo("database.migrated").pipe(
        Effect.annotateLogs({ migrations: applied.map(([id, name]) => `${id}_${name}`).join(",") }),
      );
    }
  }).pipe(Effect.withSpan("Sqlite.setup")),
);

/** Opens (or creates) the database at `filename` and migrates it. `":memory:"` works for tests. */
export const layer = (filename: string) =>
  Layer.provideMerge(
    layerSetup,
    SqliteClient.layer({
      filename,
      busyTimeout: BUSY_TIMEOUT,
      spanAttributes: { "db.name": basename(filename) },
    }),
  );

/** Opens `<dataDir>/ade.sqlite`, creating the directory when needed. */
export const layerFromDataDir = (dataDir: string) =>
  Layer.unwrap(
    Effect.try({
      try: () => {
        mkdirSync(dataDir, { recursive: true });
        return layer(databasePath(dataDir));
      },
      catch: (cause) =>
        new SqlError({
          reason: new UnknownError({ cause, operation: "open", message: "Failed to create the data directory" }),
        }),
    }),
  );

/** In-memory database, already migrated. */
export const layerMemory = layer(":memory:");
