import type { SqlExecutor } from "./db/client.ts";

/** Postgres 17 ou superior. */
export const MIN_SERVER_VERSION_NUM = 170000;

/**
 * Pronto quando o banco responde, é Postgres 17+ e tem a última migração desta versão aplicada.
 * Qualquer falha vira `false`, sem detalhes.
 */
export async function isDatabaseReady(sql: SqlExecutor, latestMigration: string, timeoutMs = 2000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const check = (async () => {
    const [row] = await sql.query<{ version: number; migrated: boolean }>(
      `SELECT current_setting('server_version_num')::int AS version,
        EXISTS (SELECT 1 FROM schema_migrations WHERE id = $1) AS migrated`,
      [latestMigration],
    );
    return row !== undefined && row.version >= MIN_SERVER_VERSION_NUM && row.migrated === true;
  })().catch(() => false);
  try {
    return await Promise.race([check, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
