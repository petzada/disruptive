/**
 * Rotas HTTP de bots, DMs, mensagens e execuções sob `/api/v1` (contrato `docs/contracts/bots-rpc.md`, issue #168).
 * Todas exigem dispositivo autenticado (`Authorization: Bearer <token>`), validam `Origin` quando presente,
 * derivam `workspaceId` da autenticação e recusam chaves desconhecidas antes de qualquer efeito.
 */
import { type Context, Hono } from "hono";
import { isCatalogBotModel } from "../../../../packages/contracts/src/bots/models.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import type { ChannelRouter } from "../channels/mentions.ts";
import { postChannelMessage } from "../channels/routes.ts";
import type { SqlClient } from "../db/client.ts";
import type { Brain, BrainKind, Face } from "../db/schema.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { fail } from "../http.ts";
import { log } from "../log.ts";
import { type Embeddings, redact } from "../memory/embeddings.ts";
import {
  decideProposal,
  type FeedbackKind,
  getProposal,
  listProposals,
  MAX_FEEDBACK_TEXT_LENGTH,
  type ProposalDecisionKind,
  type ProposalState,
  recordMessageFeedback,
} from "../memory/learning.ts";
import { MemoryStore } from "../memory/store.ts";
import type { SessionCoordinator } from "../sessions/coordinator.ts";
import type { TurnJudges } from "../sessions/judges/supervisor.ts";
import { buildInstructionPrefix, PrefixError } from "../sessions/prefix.ts";
import type { TurnBridge } from "./bridge.ts";
import { type BotProvisioner, unavailableProvisioner } from "./provisioner.ts";
import {
  type BotCreateInput,
  type BotFallbackView,
  type BotPatchInput,
  type BotView,
  createBotWithPersonalDm,
  getBot,
  getRunView,
  hashBody,
  listBots,
  listConversationMessages,
  lookupIdempotency,
  openBotDm,
  patchBot,
  persistOwnerMessage,
  runExistsInWorkspace,
  saveIdempotency,
  setBotStatus,
} from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BOT_BODY_BYTES = 256 * 1024;
const MAX_MSG_BODY_BYTES = 256 * 1024;
const MAX_FEEDBACK_BODY_BYTES = 32 * 1024;
const MAX_NAME_LEN = 40;
const MAX_DESCRIPTION_LEN = 500;
const MAX_INSTRUCTIONS_LEN = 100_000;
const MAX_FACE_FIELD_LEN = 64;
const MAX_MODEL_LEN = 200;
const MAX_MESSAGE_LEN = 100_000;
const MAX_PG_INT = 2_147_483_647;
const BRAIN_KINDS = new Set<BrainKind>(["claude", "acp", "api"]);
const FEEDBACK_KINDS = new Set<FeedbackKind>(["correction", "refusal"]);
const PROPOSAL_STATES = new Set<ProposalState>(["pending", "accepted", "rejected", "obsolete"]);
const PROPOSAL_DECISIONS = new Set<ProposalDecisionKind>(["accept", "reject"]);

export interface BotsDeps {
  embeddings?: Embeddings;
  client: SqlClient;
  hub: RealtimeHub;
  webOrigin: string | undefined;
  coordinator: SessionCoordinator;
  judges: TurnJudges;
  bridge: TurnBridge;
  provisioner?: BotProvisioner;
  /** Roteador de mensagens de canal sem menção (#302). Padrão: só regras (`channels/mentions.ts`). */
  channelRouter?: ChannelRouter;
  /** Estado das chaves do roteador por workspace (`GET /router/status`, #302). Ausente: `off` nas duas. */
  routerStatus?: (workspaceId: string) => Promise<{ jev: string; haiku: string }>;
}

// ---------------------------------------------------------------------------------------------------------------
// Cursores opacos

export function encodeBotCursor(id: string): string {
  return Buffer.from(`b1:${id}`, "utf8").toString("base64url");
}

export function decodeBotCursor(cursor: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(cursor)) return null;
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  if (!text.startsWith("b1:")) return null;
  const id = text.slice(3);
  return UUID.test(id) ? id.toLowerCase() : null;
}

export function encodeMessageCursor(input: {
  conversationId: string;
  parentId?: string | undefined;
  createdAt: string;
  id: string;
}): string {
  const payload = `m1|${input.conversationId}|${input.parentId ?? "-"}|${input.createdAt}|${input.id}`;
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeMessageCursor(
  cursor: string,
  expected: { conversationId: string; parentId?: string | undefined },
): { createdAt: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(cursor)) return null;
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const parts = text.split("|");
  if (parts.length !== 5 || parts[0] !== "m1") return null;
  const [, convId, parentToken, createdAt, id] = parts;
  if (
    convId !== expected.conversationId ||
    parentToken !== (expected.parentId ?? "-") ||
    !createdAt ||
    !id ||
    !UUID.test(id) ||
    Number.isNaN(Date.parse(createdAt))
  ) {
    return null;
  }
  return { createdAt, id: id.toLowerCase() };
}

export function encodeProposalCursor(input: {
  botId?: string | undefined;
  projectId?: string | undefined;
  conversationId?: string | undefined;
  state?: ProposalState | undefined;
  createdAt: string;
  id: string;
}): string {
  const payload = [
    "p1",
    input.botId ?? "-",
    input.projectId ?? "-",
    input.conversationId ?? "-",
    input.state ?? "-",
    input.createdAt,
    input.id,
  ].join("|");
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeProposalCursor(
  cursor: string,
  expected: {
    botId?: string | undefined;
    projectId?: string | undefined;
    conversationId?: string | undefined;
    state?: ProposalState | undefined;
  },
): { createdAt: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,384}$/.test(cursor)) return null;
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const parts = text.split("|");
  if (parts.length !== 7 || parts[0] !== "p1") return null;
  const [, botToken, projectToken, convToken, stateToken, createdAt, id] = parts;
  if (
    botToken !== (expected.botId ?? "-") ||
    projectToken !== (expected.projectId ?? "-") ||
    convToken !== (expected.conversationId ?? "-") ||
    stateToken !== (expected.state ?? "-") ||
    !createdAt ||
    !id ||
    !UUID.test(id) ||
    Number.isNaN(Date.parse(createdAt))
  ) {
    return null;
  }
  return { createdAt, id: id.toLowerCase() };
}

// ---------------------------------------------------------------------------------------------------------------
// Validação de entrada

function parseLimit(value: string | undefined): number | null {
  if (value === undefined) return LIST_DEFAULT_LIMIT;
  if (!/^\d{1,3}$/.test(value)) return null;
  const limit = Number(value);
  return limit >= 1 && limit <= LIST_MAX_LIMIT ? limit : null;
}

async function readJsonObject(
  c: Context,
  maxBytes: number,
  allowedKeys: ReadonlySet<string>,
  options: { allowEmpty?: boolean } = {},
): Promise<{ raw: string; data: Record<string, unknown> } | null> {
  const contentType = c.req.header("content-type");
  if (options.allowEmpty && contentType === undefined) {
    const text = await readBodyLimited(c.req.raw, maxBytes);
    if (text === null) return null;
    if (text.trim() === "") return { raw: "{}", data: {} };
    return null;
  }
  if (!contentType || !/^application\/json\s*(;|$)/i.test(contentType)) return null;
  const declared = c.req.header("content-length");
  if (declared !== undefined && !(/^\d+$/.test(declared) && Number(declared) <= maxBytes)) return null;
  const text = await readBodyLimited(c.req.raw, maxBytes);
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) return null;
  }
  return { raw: text, data: record };
}

function parseName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (name.length < 1 || name.length > MAX_NAME_LEN || /\p{Cc}/u.test(name)) return null;
  return name;
}

function parseFace(value: unknown): Face | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes("color") || !keys.includes("accessory")) return null;
  if (typeof record.color !== "string" || typeof record.accessory !== "string") return null;
  const color = record.color.trim();
  const accessory = record.accessory.trim();
  if (
    color.length < 1 ||
    color.length > MAX_FACE_FIELD_LEN ||
    accessory.length < 1 ||
    accessory.length > MAX_FACE_FIELD_LEN ||
    /\p{Cc}/u.test(color) ||
    /\p{Cc}/u.test(accessory)
  ) {
    return null;
  }
  return { color, accessory };
}

function parseBrain(value: unknown): Brain | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes("kind") || !keys.includes("model")) return null;
  if (typeof record.kind !== "string" || !BRAIN_KINDS.has(record.kind as BrainKind)) return null;
  if (typeof record.model !== "string") return null;
  const model = record.model.trim();
  if (model.length < 1 || model.length > MAX_MODEL_LEN || /\p{Cc}/u.test(model)) return null;
  return { kind: record.kind as BrainKind, model };
}

function parseFallback(value: unknown): BotFallbackView | null | "invalid" {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return "invalid";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!keys.every((k) => k === "kind" || k === "model" || k === "authorized")) return "invalid";
  if (typeof record.kind !== "string" || !BRAIN_KINDS.has(record.kind as BrainKind)) return "invalid";
  if (typeof record.model !== "string") return "invalid";
  const model = record.model.trim();
  if (model.length < 1 || model.length > MAX_MODEL_LEN || /\p{Cc}/u.test(model)) return "invalid";
  if (record.authorized !== undefined && typeof record.authorized !== "boolean") return "invalid";
  return { kind: record.kind as BrainKind, model, authorized: record.authorized === true };
}

function parseCreateBot(data: Record<string, unknown>): BotCreateInput | null {
  const name = parseName(data.name);
  const face = parseFace(data.face);
  const brain = parseBrain(data.brain);
  if (name === null || face === null || brain === null) return null;

  let description = "";
  if (data.description !== undefined) {
    if (typeof data.description !== "string" || data.description.length > MAX_DESCRIPTION_LEN) return null;
    description = data.description;
  }
  let instructions = "";
  if (data.instructions !== undefined) {
    if (typeof data.instructions !== "string" || data.instructions.length > MAX_INSTRUCTIONS_LEN) return null;
    instructions = data.instructions;
  }
  let fallback: BotFallbackView | null = null;
  if (data.fallback !== undefined) {
    const parsed = parseFallback(data.fallback);
    if (parsed === "invalid") return null;
    fallback = parsed;
  }
  // Bot novo só nasce com modelo do catálogo (issue #348): nada de id aposentado ou inventado.
  if (!isCatalogBotModel(brain)) return null;
  if (fallback !== null && !isCatalogBotModel(fallback)) return null;
  return { name, face, description, instructions, brain, fallback };
}

function sameModel(a: { kind: string; model: string }, b: { kind: string; model: string } | undefined): boolean {
  return b !== undefined && a.kind === b.kind && a.model === b.model;
}

/**
 * Na edição, `brain` e `fallback` precisam estar no catálogo, a menos que repitam o valor já salvo: assim o dono de
 * um bot antigo (ex.: Gemini via ACP) ainda edita nome ou instruções sem trocar de modelo. Trocar para um modelo
 * fora do catálogo é sempre recusado.
 */
function patchModelsAllowed(patch: BotPatchInput, current: BotView): boolean {
  if (patch.brain !== undefined && !isCatalogBotModel(patch.brain) && !sameModel(patch.brain, current.brain)) {
    return false;
  }
  if (
    patch.fallback !== undefined &&
    patch.fallback !== null &&
    !isCatalogBotModel(patch.fallback) &&
    !sameModel(patch.fallback, current.fallback)
  ) {
    return false;
  }
  return true;
}

function parsePatchBot(data: Record<string, unknown>): BotPatchInput | null {
  if (Object.keys(data).length === 0) return null;
  const patch: BotPatchInput = {};
  if (data.name !== undefined) {
    const name = parseName(data.name);
    if (name === null) return null;
    patch.name = name;
  }
  if (data.face !== undefined) {
    const face = parseFace(data.face);
    if (face === null) return null;
    patch.face = face;
  }
  if (data.description !== undefined) {
    if (typeof data.description !== "string" || data.description.length > MAX_DESCRIPTION_LEN) return null;
    patch.description = data.description;
  }
  if (data.instructions !== undefined) {
    if (typeof data.instructions !== "string" || data.instructions.length > MAX_INSTRUCTIONS_LEN) return null;
    patch.instructions = data.instructions;
  }
  if (data.brain !== undefined) {
    const brain = parseBrain(data.brain);
    if (brain === null) return null;
    patch.brain = brain;
  }
  if (data.fallback !== undefined) {
    const parsed = parseFallback(data.fallback);
    if (parsed === "invalid") return null;
    patch.fallback = parsed;
  }
  return patch;
}

function parseIdempotencyHeader(c: Context): string | undefined | "invalid" {
  const raw = c.req.header("idempotency-key");
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return UUID.test(trimmed) ? trimmed.toLowerCase() : "invalid";
}

async function requireDevice(c: Context<AuthEnv>, deps: BotsDeps): Promise<DeviceAuth | Response> {
  if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
  const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
  return device ?? fail(c, "unauthenticated");
}

// ---------------------------------------------------------------------------------------------------------------
// Rotas

const BOT_CREATE_KEYS = new Set(["name", "face", "description", "instructions", "brain", "fallback"]);
const BOT_PATCH_KEYS = BOT_CREATE_KEYS;
const DM_OPEN_KEYS = new Set(["projectId"]);
const MESSAGE_CREATE_KEYS = new Set(["clientMessageId", "text", "parentId", "replyToRunId"]);
const FEEDBACK_CREATE_KEYS = new Set(["kind", "text"]);
const PROPOSAL_DECISION_KEYS = new Set(["version", "decision"]);

export function createBotsRoutes(deps: BotsDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  const provisioner = deps.provisioner ?? unavailableProvisioner;

  routes.get("/bots", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const limit = parseLimit(c.req.query("limit"));
    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? undefined : decodeBotCursor(rawAfter);
    if (limit === null || after === null) return fail(c, "invalid_input");
    const page = await listBots(deps.client, device.workspaceId, after, limit);
    if (page === null) return fail(c, "invalid_input");
    const last = page.items.at(-1);
    return c.json({ items: page.items, nextCursor: page.hasMore && last ? encodeBotCursor(last.id) : null });
  });

  routes.get("/bots/:id", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const found = await getBot(deps.client, device.workspaceId, rawId.toLowerCase());
    if (found === undefined) return fail(c, "not_found");
    return c.json(found, 200);
  });

  routes.post("/bots", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const idemKey = parseIdempotencyHeader(c);
    if (idemKey === "invalid") return fail(c, "invalid_input");

    const body = await readJsonObject(c, MAX_BOT_BODY_BYTES, BOT_CREATE_KEYS);
    if (body === null) return fail(c, "invalid_input");
    const input = parseCreateBot(body.data);
    if (input === null) return fail(c, "invalid_input");

    const bodyHash = hashBody(body.raw);
    if (idemKey !== undefined) {
      const prior = await lookupIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation: "POST /bots",
        key: idemKey,
        bodyHash,
      });
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit") return c.json(prior.response, prior.status as 201);
    }

    const created = await createBotWithPersonalDm(deps.client, device.workspaceId, input);
    if (!created.ok) {
      if (created.reason === "duplicate_name") return fail(c, "conflict");
      return fail(c, "unavailable");
    }
    deps.hub.notify(device.workspaceId);

    // Tenta provisionar o container; se falhar, a configuração do bot fica salva com status "failed"
    // e o dono pode tentar de novo em POST /bots/:id/start sem perder nada.
    let finalBot = created.bot;
    if (deps.provisioner !== undefined) {
      const prov = await provisioner.start(created.bot.id);
      const nextStatus = prov.ok ? (prov.connected ? "idle" : "starting") : "failed";
      finalBot = (await setBotStatus(deps.client, device.workspaceId, created.bot.id, nextStatus)) ?? finalBot;
      deps.hub.notify(device.workspaceId);
      if (!prov.ok) log("warn", "provisionamento do bot falhou; configuração mantida", { code: prov.code });
    }

    const responseBody = {
      ...finalBot,
      conversationId: created.conversationId,
      projectId: created.projectId,
    };
    if (idemKey !== undefined) {
      await saveIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation: "POST /bots",
        key: idemKey,
        bodyHash,
        status: 201,
        response: responseBody,
      });
    }
    return c.json(responseBody, 201);
  });

  routes.patch("/bots/:id", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const botId = rawId.toLowerCase();
    const idemKey = parseIdempotencyHeader(c);
    if (idemKey === "invalid") return fail(c, "invalid_input");

    const body = await readJsonObject(c, MAX_BOT_BODY_BYTES, BOT_PATCH_KEYS);
    if (body === null) return fail(c, "invalid_input");
    const patch = parsePatchBot(body.data);
    if (patch === null) return fail(c, "invalid_input");

    const bodyHash = hashBody(body.raw);
    const operation = `PATCH /bots/${botId}`;
    if (idemKey !== undefined) {
      const prior = await lookupIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation,
        key: idemKey,
        bodyHash,
      });
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit") return c.json(prior.response, prior.status as 200);
    }

    const needsCheck =
      (patch.brain !== undefined && !isCatalogBotModel(patch.brain)) ||
      (patch.fallback !== undefined && patch.fallback !== null && !isCatalogBotModel(patch.fallback));
    if (needsCheck) {
      const current = await getBot(deps.client, device.workspaceId, botId);
      if (current === undefined) return fail(c, "not_found");
      if (!patchModelsAllowed(patch, current)) return fail(c, "invalid_input");
    }

    const updated = await patchBot(deps.client, device.workspaceId, botId, patch);
    if (!updated.ok) {
      return fail(c, updated.reason === "not_found" ? "not_found" : "conflict");
    }
    deps.hub.notify(device.workspaceId);

    if (idemKey !== undefined) {
      await saveIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation,
        key: idemKey,
        bodyHash,
        status: 200,
        response: updated.bot as unknown as Record<string, unknown>,
      });
    }
    return c.json(updated.bot, 200);
  });

  routes.post("/bots/:id/start", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const botId = rawId.toLowerCase();

    const existing = await getBot(deps.client, device.workspaceId, botId);
    if (existing === undefined) return fail(c, "not_found");

    const prov = await provisioner.start(botId);
    if (!prov.ok) {
      await setBotStatus(deps.client, device.workspaceId, botId, "failed");
      deps.hub.notify(device.workspaceId);
      log("warn", "falha ao iniciar bot", { code: prov.code });
      return fail(c, "unavailable");
    }
    const nextStatus = prov.connected ? "idle" : "starting";
    const updated = (await setBotStatus(deps.client, device.workspaceId, botId, nextStatus)) ?? existing;
    deps.hub.notify(device.workspaceId);
    return c.json(updated, 200);
  });

  routes.post("/bots/:id/stop", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const botId = rawId.toLowerCase();

    const existing = await getBot(deps.client, device.workspaceId, botId);
    if (existing === undefined) return fail(c, "not_found");

    const prov = await provisioner.stop(botId);
    if (!prov.ok) {
      log("warn", "falha ao parar bot", { code: prov.code });
      return fail(c, "unavailable");
    }
    const updated = (await setBotStatus(deps.client, device.workspaceId, botId, "stopped")) ?? existing;
    deps.hub.notify(device.workspaceId);
    return c.json(updated, 200);
  });

  routes.post("/bots/:id/dm", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const botId = rawId.toLowerCase();

    const body = await readJsonObject(c, 4096, DM_OPEN_KEYS, { allowEmpty: true });
    if (body === null) return fail(c, "invalid_input");
    let projectId: string | undefined;
    if (body.data.projectId !== undefined) {
      if (typeof body.data.projectId !== "string" || !UUID.test(body.data.projectId)) return fail(c, "invalid_input");
      projectId = body.data.projectId.toLowerCase();
    }

    const opened = await openBotDm(deps.client, device.workspaceId, botId, projectId);
    if (!opened.ok) {
      if (opened.reason === "bot_not_in_project") return fail(c, "forbidden");
      return fail(c, "not_found");
    }
    return c.json({ conversationId: opened.conversationId, projectId: opened.projectId }, opened.created ? 201 : 200);
  });

  routes.get("/conversations/:id/messages", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const conversationId = rawId.toLowerCase();

    const limit = parseLimit(c.req.query("limit"));
    const rawParent = c.req.query("parentId");
    if (rawParent !== undefined && !UUID.test(rawParent)) return fail(c, "invalid_input");
    const parentId = rawParent?.toLowerCase();
    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? undefined : decodeMessageCursor(rawAfter, { conversationId, parentId });
    if (limit === null || after === null) return fail(c, "invalid_input");

    const page = await listConversationMessages(deps.client, device.workspaceId, conversationId, {
      ...(parentId !== undefined ? { parentId } : {}),
      ...(after !== undefined ? { after } : {}),
      limit,
    });
    if (page === "not_found") return fail(c, "not_found");
    const last = page.items.at(-1);
    return c.json({
      items: page.items,
      nextCursor:
        page.hasMore && last
          ? encodeMessageCursor({ conversationId, parentId, createdAt: last.createdAt, id: last.id })
          : null,
    });
  });

  routes.post("/conversations/:id/messages", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const conversationId = rawId.toLowerCase();

    // Canal (#301): mesma rota, outro fluxo (menções, vários bots e freio).
    const [conversation] = await deps.client.query<{ kind: string }>(
      "SELECT kind FROM conversation WHERE workspace_id = $1 AND id = $2",
      [device.workspaceId, conversationId],
    );
    if (conversation?.kind === "channel") return postChannelMessage(c, deps, device, conversationId);

    const idemKey = parseIdempotencyHeader(c);
    if (idemKey === "invalid") return fail(c, "invalid_input");

    const body = await readJsonObject(c, MAX_MSG_BODY_BYTES, MESSAGE_CREATE_KEYS);
    if (body === null) return fail(c, "invalid_input");

    const rawClientMsgId = body.data.clientMessageId;
    const rawText = body.data.text;
    const rawParentId = body.data.parentId;
    const rawReplyToRunId = body.data.replyToRunId;
    if (typeof rawClientMsgId !== "string" || !UUID.test(rawClientMsgId)) return fail(c, "invalid_input");
    if (typeof rawText !== "string" || rawText.trim().length === 0 || rawText.length > MAX_MESSAGE_LEN) {
      return fail(c, "invalid_input");
    }
    if (rawParentId !== undefined && (typeof rawParentId !== "string" || !UUID.test(rawParentId))) {
      return fail(c, "invalid_input");
    }
    if (rawReplyToRunId !== undefined && (typeof rawReplyToRunId !== "string" || !UUID.test(rawReplyToRunId))) {
      return fail(c, "invalid_input");
    }

    const clientMessageId = rawClientMsgId.toLowerCase();
    const parentId = rawParentId?.toLowerCase();
    const replyToRunId = rawReplyToRunId?.toLowerCase();

    const bodyHash = hashBody(body.raw);
    const operation = `POST /conversations/${conversationId}/messages`;
    if (idemKey !== undefined) {
      const prior = await lookupIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation,
        key: idemKey,
        bodyHash,
      });
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit") return c.json(prior.response, prior.status as 202);
    }

    // 1. Persistir a entrada ANTES de enfileirar no SessionCoordinator.
    const persisted = await persistOwnerMessage(deps.client, {
      workspaceId: device.workspaceId,
      conversationId,
      clientMessageId,
      text: rawText,
      ...(parentId !== undefined ? { parentId } : {}),
      ...(replyToRunId !== undefined ? { replyToRunId } : {}),
    });
    if (!persisted.ok) {
      if (persisted.reason === "conversation_not_found" || persisted.reason === "parent_not_found") {
        return fail(c, "not_found");
      }
      return fail(c, "invalid_input");
    }

    if (!persisted.duplicate) deps.hub.notify(device.workspaceId);

    const responseBody = { messageId: persisted.messageId, runId: persisted.runId };

    // Envio repetido cujo turno já entrou na fila/executou: nunca cria um segundo turno.
    if (persisted.duplicate && persisted.hasTurn) {
      if (idemKey !== undefined) {
        await saveIdempotency(deps.client, {
          workspaceId: device.workspaceId,
          actorKey: device.deviceId,
          operation,
          key: idemKey,
          bodyHash,
          status: 202,
          response: responseBody,
        });
      }
      return c.json(responseBody, 202);
    }

    let instructions: string;
    try {
      instructions = buildInstructionPrefix({
        bot: { name: persisted.scope.botName, instructions: persisted.scope.botInstructions },
        project: { name: persisted.scope.projectName, personal: persisted.scope.projectPersonal },
      });
    } catch (error) {
      if (error instanceof PrefixError) return fail(c, "invalid_input");
      throw error;
    }

    deps.bridge.registerRun(persisted.runId, {
      conversationId,
      ...(persisted.parentId !== undefined ? { parentId: persisted.parentId } : {}),
    });

    // Reserva: envia `fallback` só se configurada, com `authorized: true` apenas quando autorizado explicitamente.
    const fallback =
      persisted.scope.botFallback === null
        ? undefined
        : {
            kind: persisted.scope.botFallback.kind,
            model: persisted.scope.botFallback.model,
            authorized: persisted.scope.botFallback.authorized === true,
          };

    const started = await deps.judges.start({
      requestId: persisted.runId,
      workspaceId: device.workspaceId,
      botId: persisted.scope.botId,
      projectId: persisted.scope.projectId,
      conversationId,
      runId: persisted.runId,
      messageId: persisted.messageId,
      text: await new MemoryStore(deps.client, deps.embeddings).context(
        { workspaceId: device.workspaceId, botId: persisted.scope.botId, projectId: persisted.scope.projectId },
        persisted.text,
      ),
      brain: persisted.scope.botBrain,
      ...(fallback !== undefined ? { fallback } : {}),
      instructions: redact(instructions),
      ...(replyToRunId !== undefined ? { replyToRunId } : {}),
    });

    if (!started.ok) {
      // Corrida: outro reenvio já concluiu o mesmo turno entre o SELECT e o startTurn.
      if (persisted.duplicate && started.reason === "finished") {
        if (idemKey !== undefined) {
          await saveIdempotency(deps.client, {
            workspaceId: device.workspaceId,
            actorKey: device.deviceId,
            operation,
            key: idemKey,
            bodyHash,
            status: 202,
            response: responseBody,
          });
        }
        return c.json(responseBody, 202);
      }
      if (started.reason === "offline" || started.reason === "backlog_full") return fail(c, "unavailable");
      if (started.reason === "bot_not_in_project") return fail(c, "forbidden");
      if (started.reason === "unknown_run" || started.reason === "invalid") return fail(c, "invalid_input");
      return fail(c, "conflict");
    }

    if (started.queued && !started.duplicate) {
      deps.bridge.recordQueued(device.workspaceId, conversationId, persisted.runId, started.sessionId);
    }

    if (idemKey !== undefined) {
      await saveIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation,
        key: idemKey,
        bodyHash,
        status: 202,
        response: responseBody,
      });
    }
    return c.json(responseBody, 202);
  });

  routes.get("/runs/:id", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const run = await getRunView(deps.client, device.workspaceId, rawId.toLowerCase());
    if (run === undefined) return fail(c, "not_found");
    return c.json(run, 200);
  });

  routes.post("/runs/:id/interrupt", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const runId = rawId.toLowerCase();

    if (!(await runExistsInWorkspace(deps.client, device.workspaceId, runId))) {
      return fail(c, "not_found");
    }
    const stopped = deps.judges.interrupt(runId);
    if (stopped.ok && stopped.duplicate) {
      deps.coordinator.interrupt(runId);
    }
    return c.json({ runId }, 202);
  });

  routes.post("/messages/:id/feedback", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const messageId = rawId.toLowerCase();

    const idemKey = parseIdempotencyHeader(c);
    if (idemKey === "invalid") return fail(c, "invalid_input");

    const body = await readJsonObject(c, MAX_FEEDBACK_BODY_BYTES, FEEDBACK_CREATE_KEYS);
    if (body === null) return fail(c, "invalid_input");

    const rawKind = body.data.kind;
    if (typeof rawKind !== "string" || !FEEDBACK_KINDS.has(rawKind as FeedbackKind)) {
      return fail(c, "invalid_input");
    }
    const kind = rawKind as FeedbackKind;

    let text: string | undefined;
    if (body.data.text !== undefined) {
      if (
        typeof body.data.text !== "string" ||
        body.data.text.trim().length === 0 ||
        body.data.text.length > MAX_FEEDBACK_TEXT_LENGTH
      ) {
        return fail(c, "invalid_input");
      }
      text = body.data.text;
    } else if (kind === "correction") {
      return fail(c, "invalid_input");
    }

    const bodyHash = hashBody(body.raw);
    const operation = `POST /messages/${messageId}/feedback`;
    if (idemKey !== undefined) {
      const prior = await lookupIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation,
        key: idemKey,
        bodyHash,
      });
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit") return c.json(prior.response, prior.status as 201);
    }

    const result = await recordMessageFeedback(deps.client, {
      workspaceId: device.workspaceId,
      messageId,
      kind,
      ...(text !== undefined ? { text } : {}),
    });
    if (!result.ok) return fail(c, "not_found");

    if (result.proposalId !== undefined) {
      deps.hub.notify(device.workspaceId);
    }

    const responseBody: Record<string, unknown> =
      result.proposalId !== undefined ? { id: result.id, proposalId: result.proposalId } : { id: result.id };

    if (idemKey !== undefined) {
      await saveIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation,
        key: idemKey,
        bodyHash,
        status: 201,
        response: responseBody,
      });
    }
    return c.json(responseBody, 201);
  });

  routes.get("/proposals", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;

    const limit = parseLimit(c.req.query("limit"));
    const rawBotId = c.req.query("botId");
    const rawProjectId = c.req.query("projectId");
    const rawConversationId = c.req.query("conversationId");
    const rawState = c.req.query("state");

    if (rawBotId !== undefined && !UUID.test(rawBotId)) return fail(c, "invalid_input");
    if (rawProjectId !== undefined && !UUID.test(rawProjectId)) return fail(c, "invalid_input");
    if (rawConversationId !== undefined && !UUID.test(rawConversationId)) return fail(c, "invalid_input");
    if (rawState !== undefined && !PROPOSAL_STATES.has(rawState as ProposalState)) return fail(c, "invalid_input");

    const botId = rawBotId?.toLowerCase();
    const projectId = rawProjectId?.toLowerCase();
    const conversationId = rawConversationId?.toLowerCase();
    const state = rawState as ProposalState | undefined;

    const rawAfter = c.req.query("after");
    const after =
      rawAfter === undefined ? undefined : decodeProposalCursor(rawAfter, { botId, projectId, conversationId, state });
    if (limit === null || after === null) return fail(c, "invalid_input");

    const page = await listProposals(deps.client, device.workspaceId, {
      ...(botId !== undefined ? { botId } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(after !== undefined ? { after } : {}),
      limit,
    });
    const last = page.items.at(-1);
    return c.json(
      {
        items: page.items,
        nextCursor:
          page.hasMore && last
            ? encodeProposalCursor({
                botId,
                projectId,
                conversationId,
                state,
                createdAt: last.createdAt,
                id: last.id,
              })
            : null,
      },
      200,
    );
  });

  routes.get("/proposals/:id", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const proposal = await getProposal(deps.client, device.workspaceId, rawId.toLowerCase());
    if (proposal === undefined) return fail(c, "not_found");
    return c.json(proposal, 200);
  });

  routes.post("/proposals/:id/decision", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const proposalId = rawId.toLowerCase();

    const idemKey = parseIdempotencyHeader(c);
    if (idemKey === "invalid") return fail(c, "invalid_input");

    const body = await readJsonObject(c, 4096, PROPOSAL_DECISION_KEYS);
    if (body === null) return fail(c, "invalid_input");

    const rawVersion = body.data.version;
    const rawDecision = body.data.decision;
    if (typeof rawVersion !== "number" || !Number.isInteger(rawVersion) || rawVersion < 1 || rawVersion > MAX_PG_INT) {
      return fail(c, "invalid_input");
    }
    if (typeof rawDecision !== "string" || !PROPOSAL_DECISIONS.has(rawDecision as ProposalDecisionKind)) {
      return fail(c, "invalid_input");
    }
    const decision = rawDecision as ProposalDecisionKind;

    const bodyHash = hashBody(body.raw);
    const operation = `POST /proposals/${proposalId}/decision`;
    if (idemKey !== undefined) {
      const prior = await lookupIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation,
        key: idemKey,
        bodyHash,
      });
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit") return c.json(prior.response, prior.status as 200);
    }

    const result = await decideProposal(deps.client, {
      workspaceId: device.workspaceId,
      proposalId,
      version: rawVersion,
      decision,
    });
    if (result.changed) deps.hub.notify(device.workspaceId);

    if (!result.ok) {
      if (result.reason === "not_found") return fail(c, "not_found");
      return fail(c, "conflict");
    }

    if (idemKey !== undefined) {
      await saveIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation,
        key: idemKey,
        bodyHash,
        status: 200,
        response: result.proposal as unknown as Record<string, unknown>,
      });
    }
    return c.json(result.proposal, 200);
  });

  return routes;
}
