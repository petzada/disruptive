/**
 * Entry point of the runner inside a bot's container. Reads the configuration from the environment, removes the
 * credential from it, opens the machine channel and runs the server's session commands until the channel ends for
 * good or the container is stopped. Exit codes: 0 stopped or replaced, 2 credential refused, 3 other protocol version,
 * 4 wrong bot, 78 bad configuration.
 */
import { join } from "node:path";

import { AcpBrainDriver } from "./brains/acp/driver.ts";
import { ApiBrainDriver } from "./brains/api/driver.ts";
import { vaultPendingCredentials } from "./brains/credentials.ts";
import { BrainRouter } from "./brains/router.ts";
import { BrainStore } from "./brains/store.ts";
import { ClaudeCodeDriver } from "./claude/driver.ts";
import { SessionJournal } from "./claude/journal.ts";
import { claudePaths, projectDir } from "./claude/launch.ts";
import { ClaudeLoginFlow } from "./claude/login.ts";
import { bunSpawnCli } from "./claude/process.ts";
import { ConfigError, loadConfig, scrubEnv } from "./config.ts";
import { RunnerConnection } from "./connection.ts";
import { gitClient } from "./git/client.ts";
import { jsonLogger } from "./log.ts";
import { EMPTY_POLICY } from "./policy.ts";
import { SessionHost } from "./sessions.ts";
import { ToolBridge } from "./tools/bridge.ts";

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

  // Claude Code on the bot's own subscription (M2-04), API and ACP brains (#165) whose keys come only from the Vault
  // (M2-08; until then every key is missing and those runs fail closed), and a reserve only when the owner authorized
  // it (`BrainRouter`). Tools (M4-01): a run gets only the tools of its `session.start`, through the bridge and the
  // local `disruptive-tools` MCP server; without them, tools stay off and the host's policy is empty.
  const paths = claudePaths(process.env.HOME?.trim() || "/home/bot");
  const bridge = new ToolBridge({ log: jsonLogger });
  // Packaged: `dist/mcp-server.js` next to `dist/main.js`. In development: the source file.
  const mcpEntry = import.meta.path.endsWith(".ts")
    ? join(import.meta.dir, "tools", "mcp-server.ts")
    : join(import.meta.dir, "mcp-server.js");
  const tools = { bridge, command: process.execPath, args: [mcpEntry] };
  const claude = new ClaudeCodeDriver({
    paths,
    journal: new SessionJournal(join(paths.stateDir, "sessions.json")),
    spawn: bunSpawnCli,
    env: process.env,
    log: jsonLogger,
    tools,
  });
  const api = new ApiBrainDriver({
    credentials: vaultPendingCredentials,
    store: new BrainStore(join(paths.stateDir, "brains", "api")),
    log: jsonLogger,
  });
  const acp = new AcpBrainDriver({
    paths,
    store: new BrainStore(join(paths.stateDir, "brains", "acp")),
    credentials: vaultPendingCredentials,
    spawn: bunSpawnCli,
    env: process.env,
    log: jsonLogger,
    tools,
  });
  const router = new BrainRouter({ claude, api, acp }, { log: jsonLogger });
  const host = new SessionHost({
    drivers: { claude: router, api: router, acp: router },
    git: (run) => gitClient(config, run, projectDir(paths, run.projectId)),
    policy: EMPTY_POLICY,
    log: jsonLogger,
  });
  // Login do Claude do bot pelo app (#350): `claude auth login` neste container, com o código colado pelo dono.
  const claudeLogin = new ClaudeLoginFlow({ paths, spawn: bunSpawnCli, env: process.env, log: jsonLogger });
  const connection = new RunnerConnection({
    ...config,
    claudeLogin,
    onSessionFrame: (frame) => host.handle(frame),
    onPoisonFrame: (frame) => host.poison(frame),
    log: jsonLogger,
  });
  host.attach(connection);

  const stop = () => {
    claudeLogin.cancel();
    host.abortAll();
    router.close();
    bridge.close();
    connection.stop();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  const outcome = await connection.run();
  claudeLogin.cancel();
  host.abortAll();
  router.close();
  bridge.close();
  jsonLogger("info", "runner stopped", { reason: outcome.reason });
  return outcome.exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
