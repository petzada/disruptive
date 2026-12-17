/**
 * Private entry of the bots-server for the machine channel (spec M2-03; issue #163). A process of its own, apart from
 * the HTTP API: it listens on the bot networks only (the launcher attaches it with the alias `machine`), keeps the
 * instance credentials in memory, asks the host launcher for containers over a Unix socket and reconciles on a timer.
 * No port is published and nothing here goes through Serve or Funnel.
 *
 * The session channel itself (turns, tool decisions, browser) lives in the API process: the runner sockets reach it
 * through the private bridge on the `machine-control` volume (`bridge.ts`, #337).
 */
import { rmSync } from "node:fs";

import { GitCredentials } from "../git/credential.ts";
import { machineGit, unixGit } from "../git/internal.ts";
import { bridgePaths, ChannelBridgeClient } from "./bridge.ts";
import { loadMachineConfig, MachineConfigError } from "./config.ts";
import { createControlHandler } from "./control.ts";
import { CredentialStore } from "./credentials.ts";
import { DesiredStateError, fileDesiredState } from "./desired.ts";
import { LauncherClient, unixTransport } from "./launcher-client.ts";
import { createMachineSocket, type MachineSocketData } from "./socket.ts";
import { type MachineLogger, MachineSupervisor } from "./supervisor.ts";

const log: MachineLogger = (level, msg, fields = {}) => {
  const line = JSON.stringify({ at: new Date().toISOString(), level, msg, ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
};

const fatal = () => {
  log("error", "falha inesperada");
  process.exit(1);
};
process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

let config: ReturnType<typeof loadMachineConfig>;
try {
  config = loadMachineConfig(process.env);
} catch (error) {
  log("error", error instanceof MachineConfigError ? error.message : "configuração inválida");
  process.exit(78);
}

const store = new CredentialStore(Date.now, config.credentialTtlMs);
// Until the first reconcile, unknown credentials are told to try again (see `reconciled` in socket.ts).
const gate = { reconciled: () => false };
const gitTransport = unixGit(config.controlSocket);
// The API owns the channel and its tool decisions (approvals → gateway, `git.open_pr` included). While the bridge is
// down every runner socket is closed with "try again" and nothing is accepted from them.
const channel = new ChannelBridgeClient({
  ...bridgePaths(config.controlSocket),
  instances: () => store.liveInstances(),
  onDown: () => socket.dropAll("bridge_down"),
  log,
});
const socket = createMachineSocket({
  store,
  heartbeatMs: config.heartbeatMs,
  log,
  channel,
  reconciled: () => gate.reconciled(),
});
let supervisor: MachineSupervisor;
try {
  supervisor = new MachineSupervisor(
    new LauncherClient(unixTransport(config.launcherSocket)),
    store,
    socket.control,
    log,
    fileDesiredState(config.stateFile),
  );
} catch (error) {
  // Fail closed: no bot is adopted or dropped on a guess, and the record is left as it is for the owner to inspect.
  log("error", error instanceof DesiredStateError ? error.message : "estado desejado ilegível", {
    file: config.stateFile,
    action: "arquivo mantido; corrija ou remova e reinicie a entrada",
  });
  process.exit(78);
}
gate.reconciled = () => supervisor.reconciled;

const git = machineGit(new GitCredentials(store), gitTransport, config.maxPushBytes);
const server = Bun.serve<MachineSocketData>({
  port: config.port,
  hostname: config.hostname,
  fetch(req, srv) {
    if (new URL(req.url).pathname.startsWith("/git/")) return git(req, srv.requestIP(req)?.address ?? "");
    const upgraded = socket.upgrade(req, srv);
    if (upgraded !== null) return upgraded;
    if (req.method === "GET" && new URL(req.url).pathname === "/healthz")
      return Response.json({ ready: true, bridge: channel.up });
    return new Response(null, { status: 404 });
  },
  websocket: socket.websocket,
});

rmSync(config.controlSocket, { force: true });
const control = Bun.serve({
  unix: config.controlSocket,
  fetch: createControlHandler(supervisor, socket.claudeStatus, socket.claudeLogin),
});

channel.start();
const reconcile = () => supervisor.reconcile().catch(() => log("warn", "reconcile failed"));
await reconcile();
const timer = setInterval(() => void reconcile(), config.reconcileMs);
log("info", "canal de máquina ouvindo", { port: config.port });

const shutdown = (signal: string) => {
  log("info", "encerrando", { signal });
  clearInterval(timer);
  channel.stop();
  // Bot containers keep running; after a restart the reconcile replaces the authorized ones with new credentials.
  void Promise.all([server.stop(), control.stop()]).then(() => process.exit(0));
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
