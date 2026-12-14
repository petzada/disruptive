import postgres from "postgres";

/** Executa SQL cru. Implementado sobre postgres.js (produção) e PGlite (testes). */
export interface SqlExecutor {
  query<T extends Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<T[]>;
  /** Executa um script com vários comandos, sem parâmetros. */
  exec(text: string): Promise<void>;
}

export interface SqlClient extends SqlExecutor {
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function wrapPostgres(sql: postgres.Sql | postgres.TransactionSql): SqlExecutor {
  return {
    async query<T extends Record<string, unknown>>(text: string, params: readonly unknown[] = []) {
      const rows = await sql.unsafe(text, params as postgres.ParameterOrJSON<never>[]);
      return rows as unknown as T[];
    },
    async exec(text) {
      await sql.unsafe(text).simple();
    },
  };
}

/** Pool do postgres.js. A URL vem só da configuração e nunca é registrada em log. */
export function createPostgresClient(sql: postgres.Sql): SqlClient {
  return {
    ...wrapPostgres(sql),
    async transaction(fn) {
      return (await sql.begin((tx) => fn(wrapPostgres(tx)))) as Awaited<ReturnType<typeof fn>>;
    },
    async close() {
      await sql.end({ timeout: 5 });
    },
  };
}

export function connectPostgres(url: string): postgres.Sql {
  return postgres(url, {
    max: 10,
    idle_timeout: 30,
    connect_timeout: 10,
    onnotice: () => {},
    connection: { application_name: "disruptive-bots-server" },
  });
}
