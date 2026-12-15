/**
 * Client-side contract for the bots HTTP API (`docs/contracts/bots-rpc.md`, issue #169).
 * Uses the schemas from `packages/contracts/src/bots/bots.ts` and translates server error codes into
 * `BotsCommandError`.
 */
import type { BotsCommandError, BotsErrorCode, BotsLinkSnapshot } from "@disruptive/desktop";
import type { Presence } from "@disruptive/ui";

import {
  type Bot,
  type BotCreated,
  type BotCreateRequest,
  type BotList,
  type BotPatchRequest,
  type BotStatus,
  type DmOpened,
  decodeBot,
  decodeBotCreated,
  decodeBotList,
  decodeDmOpened,
} from "../../../../../packages/contracts/src/bots/bots.ts";
import { toBotsError } from "./native.ts";

export type { Bot, BotCreated, BotCreateRequest, BotList, BotPatchRequest, BotStatus, DmOpened };

/** Simplified VPS connection state shown in the sidebar (spec M2-05). */
export type BotVpsConnectionState = "connected" | "reconnecting" | "offline";

export interface BotsApi {
  readonly list: (after?: string) => Promise<BotList>;
  readonly get: (botId: string) => Promise<Bot>;
  readonly create: (input: BotCreateRequest, idempotencyKey: string) => Promise<BotCreated>;
  readonly patch: (botId: string, input: BotPatchRequest, idempotencyKey: string) => Promise<Bot>;
  readonly start: (botId: string) => Promise<Bot>;
  readonly stop: (botId: string) => Promise<Bot>;
  readonly openDm: (botId: string, projectId?: string) => Promise<DmOpened>;
}

/** Maps the detailed native link state to the three sidebar states: connected, reconnecting, offline. */
export function vpsConnectionState(link: BotsLinkSnapshot | undefined, paired: boolean): BotVpsConnectionState {
  if (!paired || link === undefined) return "offline";
  if (link.state === "online") return "connected";
  if (link.state === "connecting") return "reconnecting";
  return "offline";
}

/** Maps server `BotStatus` to the visual `Presence` of `BotFace`. */
export function botPresence(status: BotStatus): Presence {
  switch (status) {
    case "idle":
      return "free";
    case "starting":
    case "busy":
      return "working";
    case "waiting":
      return "wait";
    case "stopped":
      return "off";
    case "failed":
      return "err";
  }
}

/**
 * Restricted working folder inside the bot's isolated container volume (`/home/bot`, ADR 0004).
 * Never exposes or accepts host paths.
 */
export function botVolumePath(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replaceAll(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug === "" ? "/home/bot" : `/home/bot/${slug}`;
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export interface HttpBotsApiOptions {
  readonly origin: string;
  readonly token?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

const HTTP_STATUS_FALLBACK: Readonly<Record<number, BotsErrorCode>> = {
  400: "invalid_input",
  401: "unauthenticated",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  410: "expired",
  429: "rate_limited",
  503: "unavailable",
};

async function parseErrorResponse(response: Response): Promise<BotsCommandError> {
  try {
    const body = (await response.json()) as { error?: { code?: unknown; retryAfterMs?: unknown } };
    if (body?.error !== undefined) return toBotsError(body.error);
  } catch {
    // Non-JSON error body: fall back to the HTTP status code.
  }
  return { code: HTTP_STATUS_FALLBACK[response.status] ?? "protocol" };
}

/** HTTP v1 client for `apps/bots-server` (`/api/v1/bots*`). */
export function httpBotsApi(options: HttpBotsApiOptions): BotsApi {
  const base = options.origin.replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch;

  const request = async <T>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    decode: (raw: unknown) => T,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<T> => {
    const headers: Record<string, string> = {};
    if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (idempotencyKey !== undefined) headers["Idempotency-Key"] = idempotencyKey;

    let response: Response;
    try {
      response = await doFetch(`${base}/api/v1${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw { code: "network" } satisfies BotsCommandError;
    }

    if (!response.ok) throw await parseErrorResponse(response);

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw { code: "protocol" } satisfies BotsCommandError;
    }
    try {
      return decode(json);
    } catch {
      throw { code: "protocol" } satisfies BotsCommandError;
    }
  };

  return {
    list: (after) =>
      request("GET", after === undefined ? "/bots" : `/bots?after=${encodeURIComponent(after)}`, decodeBotList),
    get: (botId) => request("GET", `/bots/${encodeURIComponent(botId)}`, decodeBot),
    create: (input, idempotencyKey) => request("POST", "/bots", decodeBotCreated, input, idempotencyKey),
    patch: (botId, input, idempotencyKey) =>
      request("PATCH", `/bots/${encodeURIComponent(botId)}`, decodeBot, input, idempotencyKey),
    start: (botId) => request("POST", `/bots/${encodeURIComponent(botId)}/start`, decodeBot),
    stop: (botId) => request("POST", `/bots/${encodeURIComponent(botId)}/stop`, decodeBot),
    openDm: (botId, projectId) =>
      request(
        "POST",
        `/bots/${encodeURIComponent(botId)}/dm`,
        decodeDmOpened,
        projectId === undefined ? {} : { projectId },
      ),
  };
}
