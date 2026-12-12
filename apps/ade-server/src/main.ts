/**
 * Entry point of the local ADE server (sidecar of the desktop app).
 *
 *   disruptive-ade --port <n> --token <hex> [--data-dir <dir>]
 *
 * Env equivalents for dev: ADE_PORT, ADE_TOKEN, ADE_DATA_DIR. SIGINT/SIGTERM shut it down cleanly.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";

import { ConfigError, loadConfig } from "./config.ts";
import { layerApp, portOf } from "./server.ts";

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError || (error instanceof Error && error.name === "TypeError")) {
    process.stderr.write(`disruptive-ade: ${error.message}\n`);
    process.exit(2);
  }
  throw error;
}

// Output may go to a closed pipe (the desktop shell went away): drop the line instead of crashing.
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

const printDevConnection = Effect.gen(function* () {
  if (config.production) return;
  const server = yield* HttpServer.HttpServer;
  const port = portOf(server.address);
  if (port === undefined) return;
  const base = `${config.host}:${port}`;
  // Dev only, on stdout and never in the log file: lets the web UI connect without the desktop shell.
  process.stdout.write(
    `disruptive-ade ${config.version} em http://${base}\n` +
      (config.tokenGenerated ? "token gerado para esta sessão de dev\n" : "") +
      `conectar: ws://${base}/ws?token=${config.token}\n`,
  );
});

printDevConnection.pipe(Effect.andThen(Effect.never), Effect.provide(layerApp(config)), BunRuntime.runMain);
