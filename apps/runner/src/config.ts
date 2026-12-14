/**
 * The runner's configuration, only from the environment the launcher sets on the container (never from arguments).
 *
 * | Variable | Use |
 * |---|---|
 * | `DISRUPTIVE_MACHINE_URL` | `wss://host/api/machines/connect`. `ws://` only to a single-label host on the internal network. |
 * | `DISRUPTIVE_INSTANCE_ID` | UUID of this container instance. |
 * | `DISRUPTIVE_BOT_ID` | UUID of the bot this container was created for. `ready` must name the same bot. |
 * | `DISRUPTIVE_MACHINE_CREDENTIAL_FILE` | File with the instance credential (preferred). |
 * | `DISRUPTIVE_MACHINE_CREDENTIAL` | The credential itself. Not both. |
 *
 * Errors name the variable, never its value. After reading, `scrubEnv` removes the credential variables so the CLIs the
 * runner starts later do not inherit them.
 */
import { readFileSync } from "node:fs";

import { MACHINE_CONNECT_PATH } from "@disruptive/contracts/machine";

export interface RunnerConfig {
  readonly url: string;
  readonly instanceId: string;
  readonly botId: string;
  readonly credential: string;
}

export type ConfigErrorCode =
  | "missing_url"
  | "invalid_url"
  | "insecure_url"
  | "missing_instance_id"
  | "invalid_instance_id"
  | "missing_bot_id"
  | "invalid_bot_id"
  | "missing_credential"
  | "ambiguous_credential"
  | "unreadable_credential"
  | "invalid_credential";

export class ConfigError extends Error {
  constructor(readonly code: ConfigErrorCode) {
    super(`runner configuration: ${code}`);
    this.name = "ConfigError";
  }
}

export const CREDENTIAL_ENV = "DISRUPTIVE_MACHINE_CREDENTIAL";
export const CREDENTIAL_FILE_ENV = "DISRUPTIVE_MACHINE_CREDENTIAL_FILE";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** A docker service name on the isolated network: one label, no dots, not an address. */
const INTERNAL_HOST = /^[a-z][a-z0-9-]{0,62}$/i;
const CREDENTIAL = /^[\x21-\x7e]{16,4096}$/;

type Env = Readonly<Record<string, string | undefined>>;

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** The internal socket URL, with no credential and nothing but the contract's path. */
export function parseMachineUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError("invalid_url");
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new ConfigError("invalid_url");
  if (url.username || url.password || url.search || url.hash) throw new ConfigError("invalid_url");
  if (url.pathname !== MACHINE_CONNECT_PATH) throw new ConfigError("invalid_url");
  if (url.protocol === "ws:" && !INTERNAL_HOST.test(url.hostname)) throw new ConfigError("insecure_url");
  return url.toString();
}

export function loadConfig(
  env: Env,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): RunnerConfig {
  const rawUrl = present(env.DISRUPTIVE_MACHINE_URL);
  if (!rawUrl) throw new ConfigError("missing_url");
  const url = parseMachineUrl(rawUrl);

  const instanceId = present(env.DISRUPTIVE_INSTANCE_ID);
  if (!instanceId) throw new ConfigError("missing_instance_id");
  if (!UUID.test(instanceId)) throw new ConfigError("invalid_instance_id");

  const botId = present(env.DISRUPTIVE_BOT_ID);
  if (!botId) throw new ConfigError("missing_bot_id");
  if (!UUID.test(botId)) throw new ConfigError("invalid_bot_id");

  const inline = present(env[CREDENTIAL_ENV]);
  const file = present(env[CREDENTIAL_FILE_ENV]);
  if (inline && file) throw new ConfigError("ambiguous_credential");
  let credential: string | undefined = inline;
  if (file) {
    try {
      credential = readFile(file).trim();
    } catch {
      throw new ConfigError("unreadable_credential");
    }
  }
  if (!credential) throw new ConfigError("missing_credential");
  if (!CREDENTIAL.test(credential)) throw new ConfigError("invalid_credential");

  return { url, instanceId: instanceId.toLowerCase(), botId: botId.toLowerCase(), credential };
}

/** Removes the credential variables from `env` (the process environment in production). */
export function scrubEnv(env: Record<string, string | undefined>): void {
  delete env[CREDENTIAL_ENV];
  delete env[CREDENTIAL_FILE_ENV];
}
