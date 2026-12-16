/**
 * Configuration of the machine entry, only from the environment (deploy/launcher/compose.launcher.yaml).
 * Errors name the variable, never the value.
 */
import { isAbsolute } from "node:path/posix";

import { pushLimit } from "../git/body.ts";
import { CREDENTIAL_TTL_MS } from "./credentials.ts";

export interface MachineConfig {
  readonly maxPushBytes: number;
  readonly port: number;
  readonly hostname: string;
  readonly launcherSocket: string;
  readonly controlSocket: string;
  readonly heartbeatMs: number;
  readonly reconcileMs: number;
  readonly credentialTtlMs: number;
  readonly stateFile: string;
}

export class MachineConfigError extends Error {
  constructor(readonly variable: string) {
    super(`${variable} inválida`);
    this.name = "MachineConfigError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new MachineConfigError(name);
  return value;
}

function path(env: Env, name: string, fallback: string): string {
  const value = env[name]?.trim() || fallback;
  if (!isAbsolute(value) || value.includes("..")) throw new MachineConfigError(name);
  return value;
}

export function loadMachineConfig(env: Env): MachineConfig {
  return {
    maxPushBytes: pushLimit(env.GIT_MAX_PUSH_BYTES),
    port: int(env, "MACHINE_PORT", 3100, 1, 65535),
    hostname: env.MACHINE_HOST?.trim() || "0.0.0.0",
    launcherSocket: path(env, "LAUNCHER_SOCKET", "/run/disruptive-launcher/api/launcher.sock"),
    controlSocket: path(env, "MACHINE_CONTROL_SOCKET", "/run/machine/control.sock"),
    heartbeatMs: int(env, "MACHINE_HEARTBEAT_MS", 25_000, 1_000, 120_000),
    reconcileMs: int(env, "MACHINE_RECONCILE_MS", 15_000, 1_000, 600_000),
    // At most the six hours of ADR 0004; shorter only to test expiry.
    credentialTtlMs: int(env, "MACHINE_CREDENTIAL_TTL_MS", CREDENTIAL_TTL_MS, 60_000, CREDENTIAL_TTL_MS),
    stateFile: path(env, "MACHINE_STATE_FILE", "/var/lib/disruptive-machine/desired.json"),
  };
}
