import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Effect from "effect/Effect";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";

import { MIGRATIONS_TABLE, migrations, runMigrations } from "./Migrations.ts";
import * as Sqlite from "./Sqlite.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>, layer = Sqlite.layerMemory) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provideService(References.MinimumLogLevel, "Warn")));

/** Message of the SQLite error under a `SqlError`. */
const sqliteMessage = (error: unknown): string =>
  String((error as { readonly reason?: { readonly cause?: unknown } }).reason?.cause);

const tableNames = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name
  `;
  return rows.map((row) => row.name);
});

const appliedMigrations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM ${sql(MIGRATIONS_TABLE)} ORDER BY migration_id
  `;
});

describe("migrations on an empty database", () => {
  test("create events, outbox, the projections and the control table", async () => {
    const tables = await run(tableNames);
    expect(tables).toEqual(
      [
        "approvals",
        "events",
        "messages",
        "outbox",
        "pr_watch",
        "projects",
        "queued_messages",
        MIGRATIONS_TABLE,
        "settings",
        "threads",
      ].sort(),
    );
  });

  test("record every migration once", async () => {
    const rows = await run(appliedMigrations);
    expect(rows.map((row) => `${row.migration_id}_${row.name}`)).toEqual(Object.keys(migrations));
  });

  test("running them again applies nothing", async () => {
    const applied = await run(runMigrations);
    expect(applied).toEqual([]);
  });

  test("turn foreign keys on", async () => {
    const value = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
        return rows[0]?.foreign_keys;
      }),
    );
    expect(value).toBe(1);
  });
});

describe("events table", () => {
  const insertOne = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO events (at, type, aggregate_id, payload) VALUES ('2026-01-01T00:00:00.000Z', 't', 'a', '{}')`;
    return sql;
  });

  test("rejects UPDATE", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* insertOne;
        return yield* Effect.result(sql`UPDATE events SET type = 'changed'`);
      }),
    );
    expect(result._tag).toBe("Failure");
    expect(result._tag === "Failure" ? sqliteMessage(result.failure) : "").toContain("append-only");
  });

  test("rejects DELETE", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* insertOne;
        const deleted = yield* Effect.result(sql`DELETE FROM events`);
        const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM events`;
        return { deleted, count: rows[0]?.n };
      }),
    );
    expect(result.deleted._tag).toBe("Failure");
    expect(result.deleted._tag === "Failure" ? sqliteMessage(result.deleted.failure) : "").toContain("append-only");
    expect(result.count).toBe(1);
  });

  test("rejects a payload that is not JSON", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* Effect.result(
          sql`INSERT INTO events (at, type, payload) VALUES ('2026-01-01T00:00:00.000Z', 't', 'not json')`,
        );
      }),
    );
    expect(result._tag).toBe("Failure");
  });
});

describe("database file", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = join(mkdtempSync(join(tmpdir(), "disruptive-ade-db-")), "nested");
  });

  afterEach(() => {
    rmSync(join(dataDir, ".."), { recursive: true, force: true });
  });

  test("opening twice does not reapply migrations, and the data survives", async () => {
    const layer = Sqlite.layerFromDataDir(dataDir);

    const first = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO settings (key, value, updated_at) VALUES ('theme', '"dark"', '2026-01-01T00:00:00.000Z')`;
        const journal = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
        return { migrations: yield* appliedMigrations, journal: journal[0]?.journal_mode };
      }),
      layer,
    );
    expect(existsSync(Sqlite.databasePath(dataDir))).toBe(true);
    expect(first.journal).toBe("wal");
    expect(first.migrations).toHaveLength(Object.keys(migrations).length);

    const second = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const settings = yield* sql<{ readonly value: string }>`SELECT value FROM settings WHERE key = 'theme'`;
        return { migrations: yield* appliedMigrations, pending: yield* runMigrations, settings };
      }),
      layer,
    );
    expect(second.migrations).toEqual(first.migrations);
    expect(second.pending).toEqual([]);
    expect(second.settings).toEqual([{ value: '"dark"' }]);
  });
});
