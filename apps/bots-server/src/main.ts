import { createApp } from "./app.ts";
import { createPasswordHasher } from "./auth/password.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { connectPostgres, createPostgresClient } from "./db/client.ts";
import { latestMigrationId, loadMigrations, MigrationError, migrate } from "./db/migrate.ts";
import { RealtimeHub } from "./events/hub.ts";
import { createEventSocket } from "./events/socket.ts";
import { isDatabaseReady } from "./health.ts";
import { errorCode, isTransient, log } from "./log.ts";
import { startServer } from "./server.ts";
import { loadWebAssets } from "./web/assets.ts";

const MIGRATE_ATTEMPTS = 30;
const RETRY_MS = 2000;

// Nenhum erro chega cru à saída: a mensagem de um driver ou do parser de URL pode trazer a senha.
const fatal = (err: unknown) => {
  log("error", "falha inesperada", { code: errorCode(err) });
  process.exit(1);
};
process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env);
} catch (err) {
  log("error", err instanceof ConfigError ? err.message : "configuração inválida");
  process.exit(1);
}

let client: ReturnType<typeof createPostgresClient>;
try {
  client = createPostgresClient(connectPostgres(config.databaseUrl));
} catch (err) {
  log("error", "DATABASE_URL inválida", { code: errorCode(err) });
  process.exit(1);
}
const migrations = loadMigrations();
const latest = latestMigrationId(migrations);
let migrated = false;

const hub = new RealtimeHub();
// A página do dono só existe com a origem web configurada; sem ela, o login web fica desligado.
const web = config.webOrigin === undefined ? undefined : await loadWebAssets();
const app = createApp({
  isReady: async () => migrated && (await isDatabaseReady(client, latest)),
  auth: { client, hasher: createPasswordHasher(), webOrigin: config.webOrigin },
  devices: { client, hub, webOrigin: config.webOrigin },
  ...(web === undefined ? {} : { web }),
});
const events = createEventSocket({ client, hub, webOrigin: config.webOrigin });
// O servidor escuta desde já, mas /healthz só responde 200 depois das migrações.
const server = startServer({ app, events, port: config.port, hostname: config.hostname });
log("info", "bots-server ouvindo", { port: config.port });
if (config.webOrigin === undefined) log("warn", "BOTS_WEB_ORIGIN ausente: login web desativado");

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
