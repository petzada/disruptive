/**
 * Rotas HTTP de canais e membros sob `/api/v1` (contrato `docs/contracts/bots-rpc.md` §M4 · Canais e roteador; #301).
 *
 * Todas exigem dispositivo autenticado, validam `Origin` quando presente, derivam o workspace da autenticação e recusam
 * chaves desconhecidas antes de qualquer efeito. Mutações exigem `Idempotency-Key` UUID e gravam `lockAuditChain` +
 * `appendAudit` + `channel.changed` na mesma transação.
 *
 * As mensagens do canal usam a rota de conversas: `bots/routes.ts` delega para {@link postChannelMessage} quando a
 * conversa é de canal.
 */
import { type Context, Hono } from "hono";
import {
  decodeBotChannelCreateRequest,
  decodeBotChannelMemberPut,
  decodeBotChannelPatchRequest,
} from "../../../../packages/contracts/src/bots/channels.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import type { BotsDeps } from "../bots/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlExecutor } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import { appendEvent } from "../events/log.ts";
import { fail } from "../http.ts";
import { errorCode, log } from "../log.ts";
import { findMentions, type RoutingDecision, routeChannelMessage } from "./mentions.ts";
import {
  archiveChannel,
  type ChannelMutationError,
  channelCandidates,
  createChannel,
  getChannel,
  getChannelDecision,
  listChannels,
  patchChannel,
  persistChannelOwnerMessage,
  putMember,
  recordDecision,
  removeMember,
  resumeChannel,
  routerHistory,
} from "./store.ts";
import { startChannelTurns } from "./turns.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CHANNEL_BODY_BYTES = 64 * 1024;
const MAX_SMALL_BODY_BYTES = 4096;
const MAX_MSG_BODY_BYTES = 256 * 1024;
const MAX_MESSAGE_LEN = 100_000;
const CHANNEL_MESSAGE_KEYS = new Set(["clientMessageId", "text", "parentId"]);

type MutationResult =
  | ChannelMutationError
  | {
      status: 200 | 201 | 204;
      response: Record<string, unknown>;
      action: string;
      target: string;
      botId?: string;
      event?: Record<string, unknown>;
      interruptRunIds?: readonly string[];
    };

function parseLimit(raw: string | undefined): number | null {
  const value = raw ?? String(LIST_DEFAULT_LIMIT);
  if (!/^\d{1,3}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= LIST_MAX_LIMIT ? n : null;
}

function decodeEmptyOrObject(raw: unknown): null {
  if (raw === null) return null;
  if (typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 0) return null;
  throw new Error("invalid_input");
}

export function encodeChannelCursor(projectId: string, includeArchived: boolean, id: string): string {
  return Buffer.from(["c1", projectId, includeArchived ? "1" : "0", id].join(":")).toString("base64url");
}

export function decodeChannelCursor(cursor: string, projectId: string, includeArchived: boolean): string | null {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(cursor)) return null;
  const [prefix, project, flag, id, ...rest] = Buffer.from(cursor, "base64url").toString().split(":");
  if (prefix !== "c1" || project !== projectId || flag !== (includeArchived ? "1" : "0") || rest.length) return null;
  return id && UUID.test(id) ? id.toLowerCase() : null;
}

function changedEvent(channel: {
  id: string;
  projectId: string;
  pausedAt?: string;
  archivedAt?: string;
}): Record<string, unknown> {
  return {
    channelId: channel.id,
    projectId: channel.projectId,
    ...(channel.pausedAt !== undefined ? { pausedAt: channel.pausedAt } : {}),
    ...(channel.archivedAt !== undefined ? { archived: true } : {}),
  };
}

async function requireDevice(c: Context, deps: BotsDeps): Promise<DeviceAuth | Response> {
  if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
  const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
  if (!device) return fail(c, "unauthenticated");
  if (Object.values(c.req.param()).some((id) => !UUID.test(id))) return fail(c, "invalid_input");
  return device;
}

export function createChannelRoutes(deps: BotsDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  // Respostas de bots que mencionam outros membros abrem os turnos deles depois do commit (freio em `brake.ts`).
  deps.bridge.useChannelDispatcher(async (outcome) => {
    await startChannelTurns(deps, {
      workspaceId: outcome.workspaceId,
      channelId: outcome.channelId,
      conversationId: outcome.conversationId,
      messageId: outcome.messageId,
      botIds: outcome.botIds,
    });
  });

  async function mutate<T>(
    c: Context,
    maxBytes: number,
    decode: (body: unknown) => T,
    apply: (tx: SqlExecutor, workspaceId: string, body: T) => Promise<MutationResult>,
  ) {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key")?.trim();
    if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, maxBytes);
    if (raw === null || (c.req.method === "DELETE" && raw !== "")) return fail(c, "invalid_input");
    let body: T;
    try {
      body = decode(raw ? JSON.parse(raw) : null);
    } catch {
      return fail(c, "invalid_input");
    }
    const { workspaceId, deviceId } = device;
    const idem = {
      workspaceId,
      actorKey: deviceId,
      operation: `${c.req.method} ${c.req.path.toLowerCase()}`,
      key: key.toLowerCase(),
      bodyHash: hashBody(raw),
    };
    let notify = false;
    let interruptRunIds: readonly string[] = [];
    const response = await deps.client.transaction(async (tx) => {
      await lockAuditChain(tx, workspaceId);
      const prior = await lookupIdempotency(tx, idem);
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit") {
        return prior.status === 204 ? c.body(null, 204) : c.json(prior.response, prior.status as 200 | 201);
      }
      const result = await apply(tx, workspaceId, body);
      if (typeof result === "string") return fail(c, result);
      await appendAudit(tx, {
        workspaceId,
        actor: { type: "device", id: deviceId },
        botId: result.botId ?? null,
        action: result.action,
        target: result.target,
        purpose: "channel",
        result: "succeeded",
      });
      for (const runId of result.interruptRunIds ?? []) {
        await appendAudit(tx, {
          workspaceId,
          actor: { type: "device", id: deviceId },
          botId: result.botId ?? null,
          action: "channel.turn_interrupted",
          target: `run:${runId}`,
          purpose: "channel",
          result: "succeeded",
        });
      }
      if (result.event) {
        await appendEvent(tx, workspaceId, "channel.changed", result.event);
        notify = true;
      }
      await saveIdempotency(tx, { ...idem, status: result.status, response: result.response });
      interruptRunIds = result.interruptRunIds ?? [];
      return result.status === 204 ? c.body(null, 204) : c.json(result.response, result.status);
    });
    for (const runId of interruptRunIds) {
      const stopped = deps.judges.interrupt(runId);
      if (stopped.ok && stopped.duplicate) deps.coordinator.interrupt(runId);
    }
    if (notify) deps.hub.notify(device.workspaceId);
    return response;
  }

  routes.get("/projects/:projectId/channels", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const queries = c.req.queries();
    if (
      Object.entries(queries).some(
        ([k, v]) => (k !== "includeArchived" && k !== "limit" && k !== "after") || v?.length !== 1,
      )
    ) {
      return fail(c, "invalid_input");
    }
    const rawArchived = c.req.query("includeArchived") ?? "false";
    if (rawArchived !== "true" && rawArchived !== "false") return fail(c, "invalid_input");
    const includeArchived = rawArchived === "true";
    const limit = parseLimit(c.req.query("limit"));
    const projectId = c.req.param("projectId").toLowerCase();
    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? undefined : decodeChannelCursor(rawAfter, projectId, includeArchived);
    if (limit === null || after === null) return fail(c, "invalid_input");
    const page = await listChannels(deps.client, device.workspaceId, projectId, {
      includeArchived,
      limit,
      ...(after !== undefined ? { after } : {}),
    });
    if (typeof page === "string") return fail(c, page);
    const last = page.items.at(-1);
    return c.json({
      items: page.items,
      nextCursor: page.hasMore && last ? encodeChannelCursor(projectId, includeArchived, last.id) : null,
    });
  });

  routes.post("/projects/:projectId/channels", (c) =>
    mutate(c, MAX_CHANNEL_BODY_BYTES, decodeBotChannelCreateRequest, async (tx, ws, input) => {
      const created = await createChannel(tx, ws, c.req.param("projectId").toLowerCase(), input);
      if (typeof created === "string") return created;
      return {
        status: 201,
        response: created,
        action: "channel.created",
        target: `channel:${created.id}`,
        event: changedEvent(created),
      };
    }),
  );

  routes.get("/channels/:id", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const channel = await getChannel(deps.client, device.workspaceId, c.req.param("id").toLowerCase());
    return channel ? c.json(channel) : fail(c, "not_found");
  });

  routes.patch("/channels/:id", (c) =>
    mutate(c, MAX_CHANNEL_BODY_BYTES, decodeBotChannelPatchRequest, async (tx, ws, patch) => {
      const id = c.req.param("id").toLowerCase();
      const updated = await patchChannel(tx, ws, id, patch);
      if (typeof updated === "string") return updated;
      return {
        status: 200,
        response: updated,
        action: "channel.updated",
        target: `channel:${id}`,
        event: changedEvent(updated),
      };
    }),
  );

  routes.post("/channels/:id/archive", (c) =>
    mutate(c, MAX_SMALL_BODY_BYTES, decodeEmptyOrObject, async (tx, ws) => {
      const id = c.req.param("id").toLowerCase();
      const archived = await archiveChannel(tx, ws, id);
      if (typeof archived === "string") return archived;
      return {
        status: 200,
        response: archived.channel,
        action: "channel.archived",
        target: `channel:${id}`,
        event: changedEvent(archived.channel),
        interruptRunIds: archived.interruptRunIds,
      };
    }),
  );

  routes.put("/channels/:id/members/:botId", (c) =>
    mutate(c, MAX_SMALL_BODY_BYTES, decodeBotChannelMemberPut, async (tx, ws, input) => {
      const id = c.req.param("id").toLowerCase();
      const botId = c.req.param("botId").toLowerCase();
      const result = await putMember(tx, ws, id, botId, input.readsAll);
      if (typeof result === "string") return result;
      return {
        status: 200,
        response: result.channel,
        action: result.added ? "channel.member.added" : "channel.member.updated",
        target: `channel:${id}`,
        botId,
        event: changedEvent(result.channel),
      };
    }),
  );

  routes.delete("/channels/:id/members/:botId", (c) =>
    mutate(
      c,
      MAX_SMALL_BODY_BYTES,
      () => null,
      async (tx, ws) => {
        const id = c.req.param("id").toLowerCase();
        const botId = c.req.param("botId").toLowerCase();
        const result = await removeMember(tx, ws, id, botId);
        if (typeof result === "string") return result;
        return {
          status: 204,
          response: {},
          action: "channel.member.removed",
          target: `channel:${id}`,
          botId,
          event: changedEvent(result.channel),
          interruptRunIds: result.interruptRunIds,
        };
      },
    ),
  );

  routes.get("/channels/:id/routing/:messageId", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const decision = await getChannelDecision(
      deps.client,
      device.workspaceId,
      c.req.param("id").toLowerCase(),
      c.req.param("messageId").toLowerCase(),
    );
    if (!decision) return fail(c, "not_found");
    return c.json({
      strategy: decision.strategy,
      botIds: [...decision.botIds],
      ...(decision.latencyMs !== undefined ? { latencyMs: decision.latencyMs } : {}),
      ...(decision.errorCode !== undefined ? { errorCode: decision.errorCode } : {}),
    });
  });

  // Estado das chaves do roteador no workspace do dispositivo. Nunca a chave nem parte dela.
  routes.get("/router/status", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const status = deps.routerStatus ? await deps.routerStatus(device.workspaceId) : { jev: "off", haiku: "off" };
    return c.json(status);
  });

  routes.post("/channels/:id/resume", (c) =>
    mutate(c, MAX_SMALL_BODY_BYTES, decodeEmptyOrObject, async (tx, ws) => {
      const id = c.req.param("id").toLowerCase();
      const result = await resumeChannel(tx, ws, id);
      if (typeof result === "string") return result;
      return {
        status: 200,
        response: result.channel,
        action: "channel.resumed",
        target: `channel:${id}`,
        ...(result.changed ? { event: changedEvent(result.channel) } : {}),
      };
    }),
  );

  return routes;
}

async function readMessageBody(c: Context): Promise<{ raw: string; data: Record<string, unknown> } | null> {
  const contentType = c.req.header("content-type");
  if (!contentType || !/^application\/json\s*(;|$)/i.test(contentType)) return null;
  const declared = c.req.header("content-length");
  if (declared !== undefined && !(/^\d+$/.test(declared) && Number(declared) <= MAX_MSG_BODY_BYTES)) return null;
  const raw = await readBodyLimited(c.req.raw, MAX_MSG_BODY_BYTES);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const data = parsed as Record<string, unknown>;
  if (Object.keys(data).some((k) => !CHANNEL_MESSAGE_KEYS.has(k))) return null;
  return { raw, data };
}

/**
 * `POST /conversations/:id/messages` numa conversa de canal: grava a mensagem do dono, resolve as menções (ou o
 * roteador, sem menção), grava a decisão e abre um turno por bot chamado. 202 `{messageId, runIds, routing}`.
 * `replyToRunId` não vale em canal (vários bots): 400.
 */
export async function postChannelMessage(
  c: Context,
  deps: BotsDeps,
  device: DeviceAuth,
  conversationId: string,
): Promise<Response> {
  const rawIdem = c.req.header("idempotency-key");
  const idemKey = rawIdem === undefined ? undefined : rawIdem.trim().toLowerCase();
  if (idemKey !== undefined && !UUID.test(idemKey)) return fail(c, "invalid_input");
  const body = await readMessageBody(c);
  if (body === null) return fail(c, "invalid_input");
  const { clientMessageId, text, parentId } = body.data;
  if (typeof clientMessageId !== "string" || !UUID.test(clientMessageId)) return fail(c, "invalid_input");
  if (typeof text !== "string" || text.trim().length === 0 || text.length > MAX_MESSAGE_LEN) {
    return fail(c, "invalid_input");
  }
  if (parentId !== undefined && (typeof parentId !== "string" || !UUID.test(parentId))) {
    return fail(c, "invalid_input");
  }

  const idem =
    idemKey === undefined
      ? undefined
      : {
          workspaceId: device.workspaceId,
          actorKey: device.deviceId,
          operation: `POST /conversations/${conversationId}/messages`,
          key: idemKey,
          bodyHash: hashBody(body.raw),
        };
  if (idem !== undefined) {
    const prior = await lookupIdempotency(deps.client, idem);
    if (prior.kind === "conflict") return fail(c, "conflict");
    if (prior.kind === "hit") return c.json(prior.response, prior.status as 202);
  }

  const persisted = await persistChannelOwnerMessage(deps.client, {
    workspaceId: device.workspaceId,
    conversationId,
    clientMessageId: clientMessageId.toLowerCase(),
    text,
    ...(typeof parentId === "string" ? { parentId: parentId.toLowerCase() } : {}),
  });
  if (!persisted.ok) {
    if (persisted.reason === "archived") return fail(c, "conflict");
    if (persisted.reason === "nested_thread") return fail(c, "invalid_input");
    return fail(c, "not_found");
  }
  if (!persisted.duplicate) deps.hub.notify(device.workspaceId);

  const { channel } = persisted;
  let decision: RoutingDecision | undefined = persisted.decision;
  if (decision === undefined) {
    const candidates = await channelCandidates(deps.client, device.workspaceId, channel.channelId);
    // O histórico só vai ao roteador quando não há menção (a menção pula o roteador).
    const routed = (await routeChannelMessage({
      text: persisted.text,
      author: "owner",
      candidates,
      workspaceId: device.workspaceId,
      channel: { id: channel.channelId, name: channel.name, topic: channel.topic },
      history:
        deps.channelRouter && findMentions(persisted.text, candidates).length === 0
          ? await routerHistory(deps.client, device.workspaceId, conversationId, persisted.messageId)
          : [],
      ...(deps.channelRouter ? { router: deps.channelRouter } : {}),
    })) ?? { strategy: "rules", botIds: [] };
    const recorded = await deps.client.transaction((tx) =>
      recordDecision(tx, {
        workspaceId: device.workspaceId,
        channelId: channel.channelId,
        conversationId,
        messageId: persisted.messageId,
        decision: routed,
      }),
    );
    decision = recorded.decision;
    if (recorded.created) deps.hub.notify(device.workspaceId);
  }

  let runIds: string[] = [];
  try {
    runIds = await startChannelTurns(deps, {
      workspaceId: device.workspaceId,
      channelId: channel.channelId,
      conversationId,
      messageId: persisted.messageId,
      botIds: decision.botIds,
    });
  } catch (error) {
    log("error", "falha ao abrir turnos do canal", { code: errorCode(error) });
    return fail(c, "unavailable");
  }

  const response = {
    messageId: persisted.messageId,
    runIds,
    routing: { strategy: decision.strategy, botIds: [...decision.botIds] },
  };
  if (idem !== undefined) await saveIdempotency(deps.client, { ...idem, status: 202, response });
  return c.json(response, 202);
}
