import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SqlClient } from "./client.ts";

export interface Migration {
  /** Nome do arquivo sem `.sql`, por exemplo `0001_schema_inicial`. Define a ordem. */
  id: string;
  sql: string;
  checksum: string;
}

export class MigrationError extends Error {
  override name = "MigrationError";
}

const MIGRATIONS_DIR = join(import.meta.dir, "migrations");
const ID_PATTERN = /^\d{4}(?:_[a-z0-9]+)+$/;
/** Chave fixa do advisory lock: duas instâncias nunca migram ao mesmo tempo. */
const LOCK_KEY = 0x6473_7231;

export function checksum(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
}

export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => {
      const id = file.slice(0, -".sql".length);
      if (!ID_PATTERN.test(id)) throw new MigrationError(`nome de migração inválido: ${file}`);
      const sql = readFileSync(join(dir, file), "utf8");
      return { id, sql, checksum: checksum(sql) };
    });
}

/**
 * Aplica as migrações pendentes numa transação única, sob advisory lock.
 * Repetir é seguro: o que já foi aplicado é pulado. Uma migração aplicada que mudou de conteúdo
 * faz a chamada falhar sem efeito. Migrações mais novas que esta versão (de uma imagem posterior,
 * antes de um rollback) são toleradas, porque as migrações são aditivas. Retorna os ids aplicados agora.
 */
export async function migrate(
  client: SqlClient,
  migrations: readonly Migration[] = loadMigrations(),
): Promise<string[]> {
  return client.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
    await tx.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      id text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = new Map(
      (await tx.query<{ id: string; checksum: string }>("SELECT id, checksum FROM schema_migrations")).map((row) => [
        row.id,
        row.checksum,
      ]),
    );
    const done: string[] = [];
    for (const migration of migrations) {
      const previous = applied.get(migration.id);
      if (previous !== undefined) {
        if (previous !== migration.checksum)
          throw new MigrationError(`migração alterada após aplicada: ${migration.id}`);
        continue;
      }
      await tx.exec(migration.sql);
      await tx.query("INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)", [
        migration.id,
        migration.checksum,
      ]);
      done.push(migration.id);
    }
    return done;
  });
}

export function latestMigrationId(migrations: readonly Migration[] = loadMigrations()): string {
  const last = migrations.at(-1);
  if (last === undefined) throw new MigrationError("nenhuma migração encontrada");
  return last.id;
}
