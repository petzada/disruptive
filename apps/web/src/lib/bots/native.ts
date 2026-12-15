/**
 * The desktop shell's link to the bots VPS (#160): commands `bots_*` and events `bots-link` and
 * `bots-event`. Every request and the event socket run in the native process; the device token stays in
 * the Windows vault and never reaches this webview. `undefined` outside Tauri.
 */
import {
  BOTS_LINK_EVENT,
  BOTS_SERVER_EVENT,
  type BotsApiRequest,
  type BotsApiResponse,
  type BotsCommandError,
  type BotsErrorCode,
  type BotsLinkSnapshot,
  type BotsStatus,
  DesktopCommand,
} from "@disruptive/desktop";

import { type DeviceList, decodeDeviceList } from "../../../../../packages/contracts/src/bots/devices.ts";
import { isTauri, loadTauriBridge, type TauriBridge } from "../ade/source.ts";

export type { BotsApiRequest, BotsApiResponse, BotsErrorCode, BotsLinkSnapshot, BotsStatus };

export interface PairInput {
  /** The origin the person confirmed, `https://host[:port]`. */
  readonly origin: string;
  readonly code: string;
  readonly label: string;
}

export interface BotsNative {
  readonly status: () => Promise<BotsStatus>;
  readonly pair: (input: PairInput) => Promise<BotsStatus>;
  readonly devices: (after?: string) => Promise<DeviceList>;
  readonly revoke: (deviceId: string) => Promise<void>;
  readonly unpair: () => Promise<{ readonly remoteRevoked: boolean }>;
  readonly connect: () => Promise<BotsLinkSnapshot>;
  readonly api?: (request: BotsApiRequest) => Promise<BotsApiResponse>;
  /** Returns the unsubscribe. */
  readonly onLink: (listener: (link: BotsLinkSnapshot) => void) => () => void;
  /** Each server frame (v1 envelope or `resync.required`). Returns the unsubscribe. */
  readonly onEvent: (listener: (frame: unknown) => void) => () => void;
}

const CODES: ReadonlySet<string> = new Set<BotsErrorCode>([
  "invalid_input",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "expired",
  "rate_limited",
  "unavailable",
  "invalid_origin",
  "invalid_code",
  "invalid_label",
  "already_paired",
  "not_paired",
  "network",
  "protocol",
  "vault",
]);

/** Reads a rejection of a `bots_*` command. Anything outside the contract becomes `protocol`. */
export function toBotsError(cause: unknown): BotsCommandError {
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const { code, retryAfterMs } = cause as { code: unknown; retryAfterMs?: unknown };
    if (typeof code === "string" && CODES.has(code)) {
      const error: BotsCommandError = { code: code as BotsErrorCode };
      if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
        error.retryAfterMs = retryAfterMs;
      }
      return error;
    }
  }
  return { code: "protocol" };
}

function subscribe<T>(bridge: () => Promise<TauriBridge>, event: string, handler: (payload: T) => void): () => void {
  let stopped = false;
  let unlisten: (() => void) | undefined;
  void bridge()
    .then((tauri) => tauri.listen<T>(event, (received) => handler(received.payload)))
    .then(
      (stop) => {
        if (stopped) stop();
        else unlisten = stop;
      },
      () => {},
    );
  return () => {
    stopped = true;
    unlisten?.();
  };
}

/** The native link, or `undefined` outside the desktop shell. `bridge` is injected in tests. */
export function desktopBots(bridge: () => Promise<TauriBridge> = loadTauriBridge): BotsNative | undefined {
  if (!isTauri()) return undefined;
  return nativeBots(bridge);
}

export function nativeBots(bridge: () => Promise<TauriBridge>): BotsNative {
  const call = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    try {
      return await (await bridge()).invoke<T>(command, args);
    } catch (cause) {
      throw toBotsError(cause);
    }
  };
  return {
    status: () => call<BotsStatus>(DesktopCommand.botsStatus),
    pair: (input) =>
      call<BotsStatus>(DesktopCommand.botsPair, { origin: input.origin, code: input.code, label: input.label }),
    devices: async (after) => {
      const raw = await call<unknown>(DesktopCommand.botsDevices, after === undefined ? {} : { after });
      try {
        return decodeDeviceList(raw);
      } catch {
        throw { code: "protocol" } satisfies BotsCommandError;
      }
    },
    revoke: (deviceId) => call<void>(DesktopCommand.botsRevoke, { deviceId }),
    unpair: () => call<{ remoteRevoked: boolean }>(DesktopCommand.botsUnpair),
    connect: () => call<BotsLinkSnapshot>(DesktopCommand.botsConnect),
    api: (request) =>
      call<BotsApiResponse>(DesktopCommand.botsApi, {
        method: request.method,
        path: request.path,
        ...(request.body === undefined ? {} : { body: request.body }),
        ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      }),
    onLink: (listener) => subscribe<BotsLinkSnapshot>(bridge, BOTS_LINK_EVENT, listener),
    onEvent: (listener) => subscribe<unknown>(bridge, BOTS_SERVER_EVENT, listener),
  };
}
