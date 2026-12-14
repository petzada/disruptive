/**
 * Entry point of the runner inside a bot's container. Reads the configuration from the environment, removes the
 * credential from it, opens the machine channel and runs the server's session commands until the channel ends for
 * good or the container is stopped. Exit codes: 0 stopped or replaced, 2 credential refused, 3 other protocol version,
 * 4 wrong bot, 78 bad configuration.
 */
import { ConfigError, loadConfig, scrubEnv } from "./config.ts";
import { RunnerConnection } from "./connection.ts";
import { jsonLogger } from "./log.ts";
import { EMPTY_POLICY } from "./policy.ts";
import { SessionHost } from "./sessions.ts";

const EXIT_CONFIG = 78;

export async function main(): Promise<number> {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    jsonLogger("error", "invalid runner configuration", {
      code: error instanceof ConfigError ? error.code : "unknown",
    });
    return EXIT_CONFIG;
  } finally {
    scrubEnv(process.env);
  }

  // No brain driver and no tool yet: drivers arrive with M2-04 and tools after the gateway (M2-07).
  const host = new SessionHost({ drivers: {}, policy: EMPTY_POLICY, log: jsonLogger });
  const connection = new RunnerConnection({
    ...config,
    onSessionFrame: (frame) => host.handle(frame),
    onPoisonFrame: (frame) => host.poison(frame),
    log: jsonLogger,
  });
  host.attach(connection);

  const stop = () => {
    host.abortAll();
    connection.stop();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  const outcome = await connection.run();
  host.abortAll();
  jsonLogger("info", "runner stopped", { reason: outcome.reason });
  return outcome.exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
