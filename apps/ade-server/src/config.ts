import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import pkg from "../package.json" with { type: "json" };

/** Server version, embedded at build time from package.json. */
export const SERVER_VERSION: string = pkg.version;

/** The server only ever binds to loopback. Never 0.0.0.0. */
export const SERVER_HOST = "127.0.0.1";

/** Resolved runtime configuration. `token` is a secret: never log it. */
export interface ServerConfig {
  readonly host: typeof SERVER_HOST;
  /** 0 asks the OS for a free port. */
  readonly port: number;
  readonly token: string;
  /** True when the token was generated because none was given (dev only). */
  readonly tokenGenerated: boolean;
  readonly dataDir: string;
  readonly logDir: string;
  readonly version: string;
  readonly production: boolean;
  /** Local loopback channel to the desktop native Vault cache (#180). Secret: never log. */
  readonly vaultBridge?: {
    readonly url: string;
    readonly token: string;
  };
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

const TOKEN_PATTERN = /^[0-9a-f]{32,}$/i;

/**
 * Env var the desktop shell passes the token in. Not a CLI flag: the command line of a process is
 * visible to every other process of the same user, the environment block is not.
 */
export const TOKEN_ENV = "DISRUPTIVE_ADE_TOKEN";
export const VAULT_BRIDGE_URL_ENV = "DISRUPTIVE_VAULT_BRIDGE_URL";
export const VAULT_BRIDGE_TOKEN_ENV = "DISRUPTIVE_VAULT_BRIDGE_TOKEN";

/** Env vars that may carry secrets. Removed from `process.env` right after reading (`takeConfig`). */
export const TOKEN_ENV_VARS: ReadonlyArray<string> = [
  TOKEN_ENV,
  "ADE_TOKEN",
  VAULT_BRIDGE_URL_ENV,
  VAULT_BRIDGE_TOKEN_ENV,
];

/**
 * Default data directory.
 * - Windows: `%LOCALAPPDATA%\disruptive`
 * - macOS: `~/Library/Application Support/disruptive`
 * - Others: `$XDG_DATA_HOME/disruptive` or `~/.local/share/disruptive`
 */
export function defaultDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (platform === "win32") {
    return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "disruptive");
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "disruptive");
  }
  return join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), "disruptive");
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

function parsePort(raw: string): number {
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`invalid port: ${raw}`);
  }
  return port;
}

/**
 * Reads the configuration from CLI flags, falling back to environment variables:
 * `--port`/`ADE_PORT`, `--data-dir`/`ADE_DATA_DIR`. The token comes first from `DISRUPTIVE_ADE_TOKEN`
 * (how the desktop shell passes it), then `--token` and `ADE_TOKEN` (dev fallbacks).
 *
 * In production a token is required. In dev, a missing token is generated.
 */
export function loadConfig(
  argv: ReadonlyArray<string> = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): ServerConfig {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      port: { type: "string" },
      token: { type: "string" },
      "data-dir": { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });

  const production = env.NODE_ENV === "production";
  const rawPort = values.port ?? env.ADE_PORT;
  const port = rawPort === undefined || rawPort === "" ? 0 : parsePort(rawPort);

  const givenToken = nonEmpty(env[TOKEN_ENV]) ?? nonEmpty(values.token) ?? nonEmpty(env.ADE_TOKEN);
  let token: string;
  let tokenGenerated = false;
  if (givenToken === undefined || givenToken === "") {
    if (production) throw new ConfigError(`missing token: set ${TOKEN_ENV} (required in production)`);
    token = randomBytes(32).toString("hex");
    tokenGenerated = true;
  } else {
    if (!TOKEN_PATTERN.test(givenToken)) {
      throw new ConfigError("invalid token: expected at least 32 hex characters");
    }
    token = givenToken;
  }

  const rawDataDir = values["data-dir"] ?? env.ADE_DATA_DIR;
  const dataDir = rawDataDir === undefined || rawDataDir === "" ? defaultDataDir(env) : rawDataDir;

  const bridgeUrl = nonEmpty(env[VAULT_BRIDGE_URL_ENV]);
  const bridgeToken = nonEmpty(env[VAULT_BRIDGE_TOKEN_ENV]);
  const vaultBridge =
    bridgeUrl && bridgeToken && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(bridgeUrl) && TOKEN_PATTERN.test(bridgeToken)
      ? { url: bridgeUrl, token: bridgeToken }
      : undefined;

  return {
    host: SERVER_HOST,
    port,
    token,
    tokenGenerated,
    dataDir,
    logDir: join(dataDir, "logs"),
    version: SERVER_VERSION,
    production,
    ...(vaultBridge === undefined ? {} : { vaultBridge }),
  };
}

/** Deletes the token env vars, so no child process (agents, terminals, git) inherits the token. */
export function scrubTokenEnv(env: Record<string, string | undefined> = process.env): void {
  for (const name of TOKEN_ENV_VARS) delete env[name];
}

/**
 * `loadConfig` on the real process, then `scrubTokenEnv`, even when the configuration is invalid.
 * Call it once, before anything spawns a child process.
 */
export function takeConfig(
  argv: ReadonlyArray<string> = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  try {
    return loadConfig(argv, env);
  } finally {
    scrubTokenEnv(env);
  }
}
