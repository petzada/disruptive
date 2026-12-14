/**
 * Entry point of the launcher on the VPS host (systemd unit `disruptive-launcher.service`). It is the only process
 * that talks to Docker. It reconciles at start and on a timer, and serves the four operations of the contract on a
 * Unix socket that only the machine entry's group can open.
 */
import { ConfigError, loadConfig } from "./config.ts";
import { createCredentialFiles } from "./credentials.ts";
import { bunExec, CliDocker } from "./docker.ts";
import { Launcher, type Logger } from "./launcher.ts";
import { createHandler, serveUnix } from "./server.ts";

const log: Logger = (level, msg, fields = {}) => {
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), level, msg, ...fields })}\n`);
};

const fatal = () => {
  log("error", "falha inesperada");
  process.exit(1);
};
process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env);
} catch (error) {
  log("error", error instanceof ConfigError ? error.message : "configuração inválida");
  process.exit(78);
}

const launcher = new Launcher(
  new CliDocker(bunExec(config.dockerBinary)),
  createCredentialFiles(config.credentialsDir),
  { scope: config.scope, runnerImage: config.runnerImage, machinePort: config.machinePort },
  log,
);

const reconcile = () =>
  launcher.reconcile().catch(() => {
    log("error", "reconcile failed");
  });
await reconcile();
const server = serveUnix(config.socketPath, createHandler(launcher, log), config.socketGroupId);
const timer = setInterval(() => void reconcile(), config.reconcileMs);
log("info", "launcher ouvindo", { scope: config.scope });

const shutdown = (signal: string) => {
  log("info", "encerrando", { signal });
  clearInterval(timer);
  // Bot containers keep running: they do not depend on the launcher, and the next start reconciles them.
  void server.stop().then(() => process.exit(0));
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
