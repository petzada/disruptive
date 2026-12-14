/**
 * The launcher's configuration, only from its own environment (the systemd unit). Requests cannot change any of it.
 * Errors name the variable, never the value.
 */
import { dirname, isAbsolute, normalize, relative } from "node:path/posix";

export interface LauncherConfig {
  readonly socketPath: string;
  readonly socketGroupId?: number;
  readonly credentialsDir: string;
  readonly scope: string;
  readonly runnerImage: string;
  readonly machinePort: number;
  readonly reconcileMs: number;
  readonly dockerBinary: string;
}

export class ConfigError extends Error {
  constructor(readonly variable: string) {
    super(`launcher configuration: ${variable} inválida`);
    this.name = "ConfigError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

const SCOPE = /^[a-z][a-z0-9-]{0,31}$/;
/** A pinned image: `repo/name:tag` or `repo/name@sha256:…`. Never `latest` and never without a tag. */
const IMAGE = /^[a-z0-9][a-z0-9._/-]{0,200}(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[a-f0-9]{64})$/;

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new ConfigError(name);
  return value;
}

function absolute(env: Env, name: string, fallback: string): string {
  const value = env[name]?.trim() || fallback;
  if (!isAbsolute(value) || value.includes("..")) throw new ConfigError(name);
  return normalize(value);
}

export function loadConfig(env: Env): LauncherConfig {
  const socketPath = absolute(env, "LAUNCHER_SOCKET", "/run/disruptive-launcher/api/launcher.sock");
  const credentialsDir = absolute(env, "LAUNCHER_CREDENTIALS_DIR", "/run/disruptive-launcher/credentials");
  // The socket's folder is mounted into the machine entry; the credentials must never be inside it.
  const rel = relative(dirname(socketPath), credentialsDir);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new ConfigError("LAUNCHER_CREDENTIALS_DIR");

  const scope = env.LAUNCHER_SCOPE?.trim() || "disruptive";
  if (!SCOPE.test(scope)) throw new ConfigError("LAUNCHER_SCOPE");
  const runnerImage = env.LAUNCHER_RUNNER_IMAGE?.trim() ?? "";
  if (!IMAGE.test(runnerImage) || runnerImage.endsWith(":latest")) throw new ConfigError("LAUNCHER_RUNNER_IMAGE");

  const rawGroup = env.LAUNCHER_SOCKET_GID?.trim();
  const config: LauncherConfig = {
    socketPath,
    credentialsDir,
    scope,
    runnerImage,
    machinePort: int(env, "LAUNCHER_MACHINE_PORT", 3100, 1, 65535),
    reconcileMs: int(env, "LAUNCHER_RECONCILE_MS", 10_000, 1_000, 600_000),
    dockerBinary: absolute(env, "LAUNCHER_DOCKER", "/usr/bin/docker"),
  };
  if (!rawGroup) return config;
  const gid = Number(rawGroup);
  if (!Number.isInteger(gid) || gid < 1 || gid > 2_147_483_647) throw new ConfigError("LAUNCHER_SOCKET_GID");
  return { ...config, socketGroupId: gid };
}
