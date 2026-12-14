/**
 * Entry point of the runner inside a bot's container. Reads the configuration from the environment, removes the
 * credential from it, opens the machine channel and runs the server's session commands until the channel ends for
 * good or the container is stopped. Exit codes: 0 stopped or replaced, 2 credential refused, 3 other protocol version,
 * 4 wrong bot, 78 bad configuration.
 */
import { join } from "node:path";

import { ClaudeCodeDriver } from "./claude/driver.ts";
import { SessionJournal } from "./claude/journal.ts";
import { claudePaths } from "./claude/launch.ts";
import { bunSpawnCli } from "./claude/process.ts";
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

  // Claude Code on the bot's own subscription (M2-04). ACP and API drivers come with #165; no tool until the gateway
  // (M2-07): the CLI starts with every tool off and the runner's policy is empty.
  const paths = claudePaths(process.env.HOME?.trim() || "/home/bot");
  const claude = new ClaudeCodeDriver({
    paths,
    journal: new SessionJournal(join(paths.stateDir, "sessions.json")),
    spawn: bunSpawnCli,
    env: process.env,
    log: jsonLogger,
  });
  const host = new SessionHost({ drivers: { claude }, policy: EMPTY_POLICY, log: jsonLogger });
  const connection = new RunnerConnection({
    ...config,
    onSessionFrame: (frame) => host.handle(frame),
    onPoisonFrame: (frame) => host.poison(frame),
    log: jsonLogger,
  });
  host.attach(connection);

  const stop = () => {
    host.abortAll();
    claude.close();
    connection.stop();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  const outcome = await connection.run();
  host.abortAll();
  claude.close();
  jsonLogger("info", "runner stopped", { reason: outcome.reason });
  return outcome.exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
