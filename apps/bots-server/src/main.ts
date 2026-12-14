import { createApp } from "./app.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { connectPostgres, createPostgresClient } from "./db/client.ts";
import { latestMigrationId, loadMigrations, MigrationError, migrate } from "./db/migrate.ts";
import { isDatabaseReady } from "./health.ts";
import { errorCode, isTransient, log } from "./log.ts";

const MIGRATE_ATTEMPTS = 30;
const RETRY_MS = 2000;

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env);
} catch (err) {
  log("error", err instanceof ConfigError ? err.message : "configuração inválida");
  process.exit(1);
}

const client = createPostgresClient(connectPostgres(config.databaseUrl));
const migrations = loadMigrations();
const latest = latestMigrationId(migrations);
let migrated = false;

// O servidor escuta desde já, mas /healthz só responde 200 depois das migrações.
const server = Bun.serve({
  port: config.port,
  hostname: config.hostname,
  fetch: createApp({ isReady: async () => migrated && (await isDatabaseReady(client, latest)) }).fetch,
});
log("info", "bots-server ouvindo", { port: config.port });

async function shutdown(signal: string): Promise<never> {
  log("info", "encerrando", { signal });
  await server.stop();
  await client.close().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

for (let attempt = 1; ; attempt++) {
  try {
    const applied = await migrate(client, migrations);
    log("info", "migrações em dia", { applied: applied.length, latest });
    migrated = true;
    break;
  } catch (err) {
    // Só falha de conexão melhora esperando; migração alterada ou SQL inválido, não.
    if (!isTransient(err) || attempt >= MIGRATE_ATTEMPTS) {
      log("error", "migração falhou", { code: errorCode(err) });
      if (err instanceof MigrationError) log("error", err.message);
      await client.close().catch(() => {});
      process.exit(1);
    }
    log("warn", "banco indisponível, tentando de novo", { attempt, code: errorCode(err) });
    await Bun.sleep(RETRY_MS);
  }
}
