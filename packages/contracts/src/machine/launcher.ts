/**
 * API of the restricted launcher on the VPS host (spec m2/03 §Gerenciar containers e credenciais por bot; ADR 0004).
 *
 * The launcher is the only process with access to Docker. The bots-server's machine entry calls it over a Unix socket
 * with these four operations and nothing else. A request names a bot and, to start it, the instance id and the
 * instance's ephemeral credential: image, volume, network, limits, user and command are fixed in the launcher's own
 * configuration and cannot be chosen by the caller. An unknown key, op or version fails before any effect.
 */

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MachineId } from "./protocol.ts";

export const LAUNCHER_API_VERSION = 1;

/** The single HTTP route of the launcher's Unix socket (`POST`, JSON). */
export const LAUNCHER_PATH = "/v1/launcher";

/** Largest request body the launcher reads. */
export const MAX_LAUNCHER_REQUEST_CHARS = 16 * 1024;

/** Largest response body the caller reads (a list of every bot fits easily). */
export const MAX_LAUNCHER_RESPONSE_CHARS = 1024 * 1024;

/**
 * Instance credential: 32 random bytes or more in base64url. Same alphabet as the `hello` credential, but stricter: the
 * launcher writes it to a file and nothing else.
 */
export const InstanceCredential = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43,512}$/));

/** IPv4 of a container on its bot's internal network. */
export const ContainerAddress = Schema.String.check(
  Schema.isPattern(/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/),
);

const Version = Schema.Literal(LAUNCHER_API_VERSION);

/** Start (or keep) the bot's container for this instance. Another instance of the same bot is replaced. */
export const LauncherStart = Schema.Struct({
  v: Version,
  op: Schema.Literal("start"),
  botId: MachineId,
  instanceId: MachineId,
  credential: InstanceCredential,
});

/** Stop and remove the bot's container and network. The bot's volume stays. Idempotent. */
export const LauncherStop = Schema.Struct({ v: Version, op: Schema.Literal("stop"), botId: MachineId });

/** Bot containers the launcher manages, running or not. */
export const LauncherList = Schema.Struct({ v: Version, op: Schema.Literal("list") });

/** Whether the egress proxy is healthy and the machine entry is up. */
export const LauncherHealth = Schema.Struct({ v: Version, op: Schema.Literal("health") });

export const LauncherRequest = Schema.Union([LauncherStart, LauncherStop, LauncherList, LauncherHealth]);
export type LauncherRequest = typeof LauncherRequest.Type;

export const InstanceState = Schema.Literals(["running", "stopped"]);
export type InstanceState = typeof InstanceState.Type;

export const LauncherInstance = Schema.Struct({
  botId: MachineId,
  instanceId: MachineId,
  state: InstanceState,
  /** Present while running: the address the machine entry expects the instance's `hello` from. */
  address: Schema.optionalKey(ContainerAddress),
  /** Present once stopped, when Docker knows it: the runner's exit code (2 means the credential was refused). */
  exitCode: Schema.optionalKey(Schema.Int),
});
export type LauncherInstance = typeof LauncherInstance.Type;

/**
 * Why an operation failed. `proxy_unavailable`, `machine_unavailable` and `isolation_failed` are the fail-closed cases:
 * nothing was started, or what was started was removed again.
 */
export const LauncherErrorCode = Schema.Literals([
  "invalid_request",
  "proxy_unavailable",
  "machine_unavailable",
  "isolation_failed",
  "docker_failed",
]);
export type LauncherErrorCode = typeof LauncherErrorCode.Type;

const Ok = Schema.Literal(true);

export const LauncherResponse = Schema.Union([
  Schema.Struct({ v: Version, ok: Ok, op: Schema.Literal("start"), instance: LauncherInstance }),
  Schema.Struct({ v: Version, ok: Ok, op: Schema.Literal("stop") }),
  Schema.Struct({ v: Version, ok: Ok, op: Schema.Literal("list"), instances: Schema.Array(LauncherInstance) }),
  Schema.Struct({ v: Version, ok: Ok, op: Schema.Literal("health"), proxy: Schema.Boolean, machine: Schema.Boolean }),
  Schema.Struct({ v: Version, ok: Schema.Literal(false), code: LauncherErrorCode }),
]);
export type LauncherResponse = typeof LauncherResponse.Type;

const strict = { onExcessProperty: "error" } as const;
const decodeRequest = Schema.decodeUnknownOption(LauncherRequest, strict);
const decodeResponse = Schema.decodeUnknownOption(LauncherResponse, strict);

function parse<T>(raw: string, limit: number, decode: (input: unknown) => Option.Option<T>): T | undefined {
  if (raw.length > limit) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return Option.getOrUndefined(decode(parsed));
}

/** Decodes a request body. `undefined` for anything outside the contract (never says which value was wrong). */
export function decodeLauncherRequest(raw: string): LauncherRequest | undefined {
  return parse(raw, MAX_LAUNCHER_REQUEST_CHARS, decodeRequest);
}

/** Decodes a response body on the caller's side. */
export function decodeLauncherResponse(raw: string): LauncherResponse | undefined {
  return parse(raw, MAX_LAUNCHER_RESPONSE_CHARS, decodeResponse);
}
