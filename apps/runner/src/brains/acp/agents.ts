/**
 * The ACP agents a bot may run, by id. Closed list: the server names an agent (`brain.model` is `agent/model`), never a
 * command, so nothing the server sends picks what runs in the container. The image ships each CLI at a fixed version
 * (`apps/runner/Dockerfile`).
 */
import { join } from "node:path/posix";

import { INHERITED_ENV } from "../../claude/launch.ts";

export interface AcpAgent {
  readonly id: string;
  readonly command: string;
  readonly args: (model: string) => string[];
  /** The variable the agent reads its key from. Set only on the agent's own process, from the Vault's key. */
  readonly keyEnv: string;
  /** Variables that turn off the agent's telemetry, updates and other traffic of its own. */
  readonly fixedEnv: Readonly<Record<string, string>>;
}

export const ACP_AGENTS: Readonly<Record<string, AcpAgent>> = {
  gemini: {
    id: "gemini",
    command: "gemini",
    args: (model) => ["--experimental-acp", "--model", model],
    keyEnv: "GEMINI_API_KEY",
    fixedEnv: {
      GEMINI_TELEMETRY_ENABLED: "false",
      GEMINI_CLI_DISABLE_AUTO_UPDATE: "true",
      NO_BROWSER: "true",
    },
  },
};

const MODEL = /^[A-Za-z0-9._:\-[\]]{1,200}$/;

export function acpAgent(id: string): AcpAgent | undefined {
  return Object.hasOwn(ACP_AGENTS, id) ? ACP_AGENTS[id] : undefined;
}

export function isAcpModel(model: string): boolean {
  return MODEL.test(model);
}

/** The agent's whole environment: the allowlist, its fixed switches, the bot's home and the key. */
export function acpEnv(
  agent: AcpAgent,
  home: string,
  key: string,
  inherited: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV) {
    const value = inherited[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return { ...env, ...agent.fixedEnv, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), [agent.keyEnv]: key };
}
