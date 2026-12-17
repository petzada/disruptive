/**
 * Client-side contract for the bots HTTP API (`docs/contracts/bots-rpc.md`, issue #169).
 * Uses the schemas from `packages/contracts/src/bots/bots.ts` and translates server error codes into
 * `BotsCommandError`.
 */
import {
  type AdeSuggestion,
  type Bot,
  type BotApprovalCard,
  type BotApprovalDecisionKind,
  type BotApprovalDecisionRequest,
  type BotApprovalList,
  type BotApprovalRisk,
  type BotApprovalState,
  type BotCreated,
  type BotCreateRequest,
  type BotGitPermissions,
  type BotGitPermissionsPatch,
  type BotList,
  type BotPatchRequest,
  type BotProject,
  type BotStatus,
  type CaseHandoff,
  type CaseHandoffAccepted,
  type CaseHandoffCreateRequest,
  type ConversationMessageList,
  type DmOpened,
  decodeAdeSuggestionList,
  decodeBot,
  decodeBotApprovalCard,
  decodeBotApprovalList,
  decodeBotCreated,
  decodeBotGitPermissions,
  decodeBotList,
  decodeBotProjectList,
  decodeCaseHandoff,
  decodeCaseHandoffAccepted,
  decodeCaseHandoffCreateRequest,
  decodeConversationMessageList,
  decodeDmOpened,
  decodeMessageAccepted,
  decodeRunInterruptAccepted,
  decodeRunView,
  type MessageAccepted,
  type MessageCreateRequest,
  type RunInterruptAccepted,
  type RunView,
} from "@disruptive/contracts";
import type {
  BotsApiRequest,
  BotsApiResponse,
  BotsCommandError,
  BotsErrorCode,
  BotsLinkSnapshot,
} from "@disruptive/desktop";
import type { Presence } from "@disruptive/ui";

import { type BoardApi, boardApi } from "./board.ts";
import { type ClaudeLoginApi, claudeLoginApi } from "./claude-login.ts";
import { type ConnectorApi, connectorApi } from "./connectors.ts";
import { type DecisionApi, decisionApi } from "./decisions.ts";
import { toBotsError } from "./errors.ts";
import { type GrantApi, grantApi } from "./grants.ts";
import { type ProjectApi, projectApi } from "./projects.ts";
import { routineApi } from "./routines.ts";
import { type BotSearch, searchApi } from "./search.ts";
import { type SkillApi, skillApi } from "./skills.ts";
import { type WhatsAppApi, whatsappApi } from "./whatsapp.ts";

export type {
  Bot,
  BotApprovalCard,
  BotApprovalDecisionKind,
  BotApprovalDecisionRequest,
  BotApprovalList,
  BotApprovalRisk,
  BotApprovalState,
  BotCreated,
  BotCreateRequest,
  BotList,
  BotPatchRequest,
  BotStatus,
  DmOpened,
};

/** Simplified VPS connection state shown in the sidebar (spec M2-05). */
export type BotVpsConnectionState = "connected" | "reconnecting" | "offline";

export interface ListBotApprovalsOptions {
  readonly state?: BotApprovalState | undefined;
  readonly botId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly runId?: string | undefined;
  readonly after?: string | undefined;
  readonly limit?: number | undefined;
}

export interface BotsApi {
  readonly routines?: ReturnType<typeof routineApi>;
  /** Unified feed and decision routes of the Decisões screen (spec M3-07). */
  readonly decisions?: DecisionApi;
  /** Bot projects CRUD, links, repositories and shared memory (spec M3-04). */
  readonly botProjects?: ProjectApi;
  /** Task board of a bot project and the GitHub issue picker (spec M3-06). */
  readonly board?: BoardApi;
  /** Global text search of the ⌘K palette (spec M3-08). */
  readonly search?: BotSearch;
  /** Skills: list, versions, editor, import and the bots they are bound to (spec M4-08). */
  readonly skills?: SkillApi;
  /** MCP connectors of a bot project: list, OAuth, tools and their decisions (spec M4-01 [4.1.4]). */
  readonly connectors?: ConnectorApi;
  /** Tool grants of a bot in a project (`bot_tool_grant`, spec M4-01). */
  readonly grants?: GrantApi;
  /** WhatsApp: conta e pareamento, conversas, níveis, padrões e ligações do dono (spec M4-03 [4.3.4]). */
  readonly whatsapp?: WhatsAppApi;
  /** Login do Claude Code do bot, no container dele (#350). */
  readonly claudeLogin?: ClaudeLoginApi;
  readonly projects: () => Promise<BotProject[]>;
  readonly suggestions: (id: string) => Promise<AdeSuggestion[]>;
  readonly markOpened: (id: string) => Promise<void>;
  readonly handoff: (id: string) => Promise<CaseHandoff>;
  readonly passCase: (body: CaseHandoffCreateRequest) => Promise<CaseHandoffAccepted>;
  readonly messages: (id: string, after?: string) => Promise<ConversationMessageList>;
  readonly send: (id: string, input: MessageCreateRequest) => Promise<MessageAccepted>;
  readonly run: (id: string) => Promise<RunView>;
  readonly interrupt: (id: string) => Promise<RunInterruptAccepted>;
  readonly list: (after?: string) => Promise<BotList>;
  readonly permissions: (botId: string) => Promise<BotGitPermissions>;
  readonly patchPermissions: (
    botId: string,
    patch: BotGitPermissionsPatch,
    idempotencyKey: string,
  ) => Promise<BotGitPermissions>;
  readonly get: (botId: string) => Promise<Bot>;
  readonly create: (input: BotCreateRequest, idempotencyKey: string) => Promise<BotCreated>;
  readonly patch: (botId: string, input: BotPatchRequest, idempotencyKey: string) => Promise<Bot>;
  readonly start: (botId: string) => Promise<Bot>;
  readonly stop: (botId: string) => Promise<Bot>;
  readonly openDm: (botId: string, projectId?: string) => Promise<DmOpened>;
  readonly approvals: (options?: ListBotApprovalsOptions) => Promise<BotApprovalList>;
  readonly approval: (approvalId: string) => Promise<BotApprovalCard>;
  readonly decideApproval: (
    approvalId: string,
    input: BotApprovalDecisionRequest,
    idempotencyKey: string,
  ) => Promise<BotApprovalCard>;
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
  readonly fetch?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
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

export type BotsApiTransport = (request: BotsApiRequest) => Promise<BotsApiResponse>;

/** Builds a typed `BotsApi` over any JSON transport (Tauri `bots_api` or HTTP `fetch`). */
export function createBotsApi(transport: BotsApiTransport): BotsApi {
  const call = async <T>(request: BotsApiRequest, decode: (raw: unknown) => T): Promise<T> => {
    const response = await transport(request);
    try {
      return decode(response.body);
    } catch {
      throw { code: "protocol" } satisfies BotsCommandError;
    }
  };

  return {
    routines: routineApi(call, generateIdempotencyKey),
    decisions: decisionApi(call),
    botProjects: projectApi(call, generateIdempotencyKey),
    board: boardApi(call, generateIdempotencyKey),
    search: searchApi(call),
    skills: skillApi(call, generateIdempotencyKey),
    connectors: connectorApi(call, generateIdempotencyKey),
    grants: grantApi(call, generateIdempotencyKey),
    whatsapp: whatsappApi(call, generateIdempotencyKey),
    claudeLogin: claudeLoginApi(call),
    projects: async () => {
      const projects: BotProject[] = [];
      let after: string | null = null;
      do {
        const path: string = after ? `/projects?after=${encodeURIComponent(after)}` : "/projects";
        const page = await call({ method: "GET", path }, decodeBotProjectList);
        projects.push(...page.items);
        after = page.nextCursor;
      } while (after);
      return projects;
    },
    suggestions: async (id) => {
      const items: AdeSuggestion[] = [];
      const cursors = new Set<string>();
      let after: string | null = null;
      do {
        const path: string =
          "/conversations/" +
          encodeURIComponent(id) +
          "/suggestions" +
          (after ? `?after=${encodeURIComponent(after)}` : "");
        const page = await call({ method: "GET", path }, decodeAdeSuggestionList);
        items.push(...page.items);
        after = page.nextCursor;
        if (after && cursors.has(after)) throw new Error("cursor");
        if (after) cursors.add(after);
      } while (after);
      return items;
    },
    markOpened: (id) =>
      call(
        {
          method: "POST",
          path: `/ade-suggestions/${encodeURIComponent(id)}/opened`,
          body: {},
          idempotencyKey: generateIdempotencyKey(),
        },
        () => undefined,
      ),
    handoff: (id) => call({ method: "GET", path: `/handoffs/${encodeURIComponent(id)}` }, decodeCaseHandoff),
    passCase: (body) =>
      call(
        {
          method: "POST",
          path: "/handoffs",
          body: decodeCaseHandoffCreateRequest(body),
          idempotencyKey: body.clientMessageId,
        },
        decodeCaseHandoffAccepted,
      ),
    messages: (id, after) =>
      call(
        {
          method: "GET",
          path: `/conversations/${encodeURIComponent(id)}/messages?limit=100${after === undefined ? "" : `&after=${encodeURIComponent(after)}`}`,
        },
        decodeConversationMessageList,
      ),
    send: (id, input) =>
      call(
        {
          method: "POST",
          path: `/conversations/${encodeURIComponent(id)}/messages`,
          body: input,
          idempotencyKey: input.clientMessageId,
        },
        decodeMessageAccepted,
      ),
    run: (id) => call({ method: "GET", path: `/runs/${encodeURIComponent(id)}` }, decodeRunView),
    interrupt: (id) =>
      call({ method: "POST", path: `/runs/${encodeURIComponent(id)}/interrupt` }, decodeRunInterruptAccepted),
    list: (after) =>
      call(
        { method: "GET", path: after === undefined ? "/bots" : `/bots?after=${encodeURIComponent(after)}` },
        decodeBotList,
      ),
    permissions: (botId) =>
      call({ method: "GET", path: `/bots/${encodeURIComponent(botId)}/permissions` }, decodeBotGitPermissions),
    patchPermissions: (botId, body, idempotencyKey) =>
      call(
        { method: "PATCH", path: `/bots/${encodeURIComponent(botId)}/permissions`, body, idempotencyKey },
        decodeBotGitPermissions,
      ),
    get: (botId) => call({ method: "GET", path: `/bots/${encodeURIComponent(botId)}` }, decodeBot),
    create: (input, idempotencyKey) =>
      call({ method: "POST", path: "/bots", body: input, idempotencyKey }, decodeBotCreated),
    patch: (botId, input, idempotencyKey) =>
      call({ method: "PATCH", path: `/bots/${encodeURIComponent(botId)}`, body: input, idempotencyKey }, decodeBot),
    start: (botId) => call({ method: "POST", path: `/bots/${encodeURIComponent(botId)}/start` }, decodeBot),
    stop: (botId) => call({ method: "POST", path: `/bots/${encodeURIComponent(botId)}/stop` }, decodeBot),
    openDm: (botId, projectId) =>
      call(
        {
          method: "POST",
          path: `/bots/${encodeURIComponent(botId)}/dm`,
          body: projectId === undefined ? {} : { projectId },
        },
        decodeDmOpened,
      ),
    approvals: (options) => {
      const params: string[] = [];
      if (options?.state !== undefined) params.push(`state=${encodeURIComponent(options.state)}`);
      if (options?.botId !== undefined) params.push(`botId=${encodeURIComponent(options.botId)}`);
      if (options?.projectId !== undefined) params.push(`projectId=${encodeURIComponent(options.projectId)}`);
      if (options?.runId !== undefined) params.push(`runId=${encodeURIComponent(options.runId)}`);
      if (options?.after !== undefined) params.push(`after=${encodeURIComponent(options.after)}`);
      if (options?.limit !== undefined) params.push(`limit=${encodeURIComponent(String(options.limit))}`);
      const query = params.length > 0 ? `?${params.join("&")}` : "";
      return call({ method: "GET", path: `/approvals${query}` }, decodeBotApprovalList);
    },
    approval: (approvalId) =>
      call({ method: "GET", path: `/approvals/${encodeURIComponent(approvalId)}` }, decodeBotApprovalCard),
    decideApproval: (approvalId, input, idempotencyKey) =>
      call(
        {
          method: "POST",
          path: `/approvals/${encodeURIComponent(approvalId)}/decision`,
          body: input,
          idempotencyKey,
        },
        decodeBotApprovalCard,
      ),
  };
}

/** HTTP v1 client for `apps/bots-server` (`/api/v1/bots*`), usable directly in PWA/tests. */
export function httpBotsApi(options: HttpBotsApiOptions): BotsApi {
  const base = options.origin.replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch;

  return createBotsApi(async (request) => {
    const headers: Record<string, string> = {};
    if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
    if (request.zip !== undefined) headers["Content-Type"] = "application/zip";
    else if (request.body !== undefined) headers["Content-Type"] = "application/json";
    if (request.idempotencyKey !== undefined) headers["Idempotency-Key"] = request.idempotencyKey;

    const body: BodyInit | undefined =
      request.zip !== undefined
        ? (request.zip as Uint8Array<ArrayBuffer>)
        : request.body === undefined
          ? undefined
          : JSON.stringify(request.body);
    let response: Response;
    try {
      response = await doFetch(`${base}/api/v1${request.path}`, {
        method: request.method,
        headers,
        ...(body === undefined ? {} : { body }),
      });
    } catch {
      throw { code: "network" } satisfies BotsCommandError;
    }

    if (!response.ok) throw await parseErrorResponse(response);

    if (response.status === 204) return { status: 204, body: null };
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw { code: "protocol" } satisfies BotsCommandError;
    }
    return { status: response.status, body: json };
  });
}
