import { PGlite, type Transaction } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { SqlClient, SqlExecutor } from "../db/client.ts";

/** Postgres real (WASM) para os testes, sem Docker. Com `dataDir` persiste em disco. */
export async function createPgliteClient(dataDir?: string): Promise<{ client: SqlClient; pg: PGlite }> {
  const pg = await PGlite.create(dataDir, { extensions: { vector } });
  const wrap = (db: PGlite | Transaction): SqlExecutor => ({
    async query<T extends Record<string, unknown>>(text: string, params: readonly unknown[] = []) {
      const result = await db.query<T>(text, [...params]);
      return result.rows;
    },
    async exec(text) {
      await db.exec(text);
    },
  });
  const client: SqlClient = {
    ...wrap(pg),
    transaction: (fn) => pg.transaction((tx) => fn(wrap(tx))),
    close: () => pg.close(),
  };
  return { client, pg };
}
