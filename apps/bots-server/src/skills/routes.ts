/**
 * Rotas de skills, versões e ligação aos bots (docs/contracts/bots-rpc.md §M4 · Skills; spec M4-08; issue #304).
 *
 * Só o dono, por um dispositivo autenticado, cria, publica, volta versão, arquiva e liga skills a bots. Toda mutação
 * exige `Idempotency-Key` UUID, confere `version` (409 se divergir) e grava `lockAuditChain` + `appendAudit` e o evento
 * na mesma transação. A auditoria guarda ids e números de versão, nunca o conteúdo. Pacote inválido responde
 * `invalid_input` com `error.reason` (lista fechada de {@link SkillRejectReason}), sem o valor recusado.
 *
 * Importação por zip e pelo GitHub, publicação e descarte de `staged` e a entrega ao bot ficam para #305.
 */
import { createHash } from "node:crypto";
import { type Context, Hono } from "hono";
import {
  decodeBotSkillPutRequest,
  decodeSkillCreateRequest,
  decodeSkillPatchRequest,
  decodeSkillSetCurrentRequest,
  decodeSkillVersionCreateRequest,
  SKILL_LIMITS,
  type SkillRejectReason,
} from "../../../../packages/contracts/src/bots/skills.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { appendEvent } from "../events/log.ts";
import { errorBody, fail } from "../http.ts";
import { buildEditorPackage, type SkillPackage, SkillValidationError } from "./parse.ts";
import {
  addSkillVersion,
  createSkill,
  deleteBotSkill,
  getSkill,
  getSkillVersion,
  listBotSkills,
  listSkills,
  listSkillVersions,
  patchSkill,
  putBotSkill,
  type SkillStoreError,
  setCurrentSkillVersion,
} from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR = /^[A-Za-z0-9_-]{1,256}$/;
/** `POST /skills`: um `SKILL.md` de até 1 MB, com folga para o escape do JSON. */
const MAX_CREATE_BODY_BYTES = 3 * 1024 * 1024;
/** `POST /skills/:id/versions`: até 5 MB de arquivos, com folga para o escape do JSON. */
const MAX_VERSION_BODY_BYTES = 12 * 1024 * 1024;
const MAX_SMALL_BODY_BYTES = 4096;

export interface SkillRoutesDeps {
  client: SqlClient;
  webOrigin: string | undefined;
  hub?: RealtimeHub;
}

type MutationResult =
  | SkillStoreError
  | { reason: SkillRejectReason }
  | {
      status: 200 | 201 | 204;
      response: Record<string, unknown>;
      action: string;
      target: string;
      purpose: string;
      botId?: string;
      event?: { type: string; data: Record<string, unknown> };
    };

function rejected(c: Context, reason: SkillRejectReason): Response {
  const body = errorBody("invalid_input");
  return c.json({ error: { ...body.error, reason } }, 400);
}

function parseLimit(raw: string | undefined): number | null {
  const value = raw ?? String(LIST_DEFAULT_LIMIT);
  if (!/^\d{1,3}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= LIST_MAX_LIMIT ? n : null;
}

const encodeCursor = (parts: readonly (string | number)[]) => Buffer.from(parts.join(":")).toString("base64url");

/** Partes de um cursor com o prefixo e o vínculo esperados; `null` se inválido, de outro filtro ou de outro recurso. */
function decodeCursor(raw: string, prefix: string, binding: string, size: number): string[] | null {
  if (!CURSOR.test(raw)) return null;
  const parts = Buffer.from(raw, "base64url").toString().split(":");
  if (parts.length !== size || parts[0] !== prefix || parts[1] !== binding) return null;
  return parts.slice(2);
}

/** Só as chaves esperadas, cada uma uma vez. */
function queryAllowed(c: Context, allowed: readonly string[]): boolean {
  return Object.entries(c.req.queries()).every(([k, v]) => allowed.includes(k) && v?.length === 1);
}

const packageOf = (content: string, files?: readonly { path: string; content: string }[]): SkillPackage =>
  buildEditorPackage(content, files ?? []);

export function createSkillRoutes(deps: SkillRoutesDeps) {
  const routes = new Hono<AuthEnv>();

  async function deviceFor(c: Context) {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    if (Object.values(c.req.param()).some((id) => !UUID.test(id))) return fail(c, "invalid_input");
    return device;
  }

  const param = (c: Context, name: string) => (c.req.param(name) ?? "").toLowerCase();

  /**
   * Mutação padrão: dispositivo, `Idempotency-Key`, corpo limitado e decodificado (e o pacote validado) antes de
   * qualquer efeito; depois, na mesma transação, chave, mudança, auditoria, evento e resposta guardada.
   */
  async function mutate<T>(
    c: Context,
    maxBytes: number,
    decode: (body: unknown) => T,
    apply: (tx: SqlExecutor, workspaceId: string, body: T) => Promise<MutationResult>,
  ) {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key");
    if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, maxBytes);
    if (raw === null || (c.req.method === "DELETE" ? raw !== "" : raw === "")) return fail(c, "invalid_input");
    let body: T;
    try {
      body = decode(raw ? JSON.parse(raw) : null);
    } catch (error) {
      if (error instanceof SkillValidationError) return rejected(c, error.reason);
      return fail(c, "invalid_input");
    }
    const { workspaceId, deviceId } = device;
    const idem = {
      workspaceId,
      actorKey: deviceId,
      operation: `${c.req.method} ${c.req.path.toLowerCase()}`,
      key,
      bodyHash: hashBody(raw),
    };
    let notify = false;
    const response = await deps.client.transaction(async (tx) => {
      // Serializa também a consulta da chave para repetições concorrentes.
      await lockAuditChain(tx, workspaceId);
      const prior = await lookupIdempotency(tx, idem);
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit")
        return prior.status === 204 ? c.body(null, 204) : c.json(prior.response, prior.status as 200 | 201);
      const result = await apply(tx, workspaceId, body);
      if (typeof result === "string") return fail(c, result);
      if ("reason" in result) return rejected(c, result.reason);
      await appendAudit(tx, {
        workspaceId,
        actor: { type: "device", id: deviceId },
        botId: result.botId ?? null,
        action: result.action,
        target: result.target,
        purpose: result.purpose,
        result: "succeeded",
      });
      if (result.event) {
        await appendEvent(tx, workspaceId, result.event.type, result.event.data);
        notify = true;
      }
      await saveIdempotency(tx, { ...idem, status: result.status, response: result.response });
      return result.status === 204 ? c.body(null, 204) : c.json(result.response, result.status);
    });
    if (notify) deps.hub?.notify(workspaceId);
    return response;
  }

  const skillChanged = (skill: { id: string; currentVersion?: { id: string } }) => ({
    type: "skill.changed",
    data: { skillId: skill.id, currentVersionId: skill.currentVersion?.id ?? null },
  });

  // ── Leitura ───────────────────────────────────────────────────────────────────────────────────────────────────

  routes.get("/skills", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (!queryAllowed(c, ["query", "includeArchived", "after", "limit"])) return fail(c, "invalid_input");
    const query = (c.req.query("query") ?? "").trim();
    if (query.length > SKILL_LIMITS.queryChars || query.includes("\0")) return fail(c, "invalid_input");
    const archivedRaw = c.req.query("includeArchived") ?? "false";
    if (archivedRaw !== "true" && archivedRaw !== "false") return fail(c, "invalid_input");
    const includeArchived = archivedRaw === "true";
    const limit = parseLimit(c.req.query("limit"));
    if (limit === null) return fail(c, "invalid_input");
    const binding = createHash("sha256").update(`${includeArchived}\0${query}`).digest("hex").slice(0, 16);
    let after: { name: string; id: string } | undefined;
    const rawAfter = c.req.query("after");
    if (rawAfter !== undefined) {
      const parts = decodeCursor(rawAfter, "k1", binding, 4);
      const [name, id] = parts ?? [];
      if (!name || !id || !UUID.test(id)) return fail(c, "invalid_input");
      after = { name, id: id.toLowerCase() };
    }
    const page = await listSkills(deps.client, device.workspaceId, {
      ...(query ? { query } : {}),
      includeArchived,
      limit,
      ...(after ? { after } : {}),
    });
    const last = page.items.at(-1);
    return c.json({
      items: page.items,
      nextCursor: page.hasMore && last ? encodeCursor(["k1", binding, last.name, last.id]) : null,
    });
  });

  routes.get("/skills/:id", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const skill = await getSkill(deps.client, device.workspaceId, param(c, "id"));
    return typeof skill === "string" ? fail(c, skill) : c.json(skill);
  });

  routes.get("/skills/:id/versions", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (!queryAllowed(c, ["after", "limit"])) return fail(c, "invalid_input");
    const limit = parseLimit(c.req.query("limit"));
    if (limit === null) return fail(c, "invalid_input");
    const skillId = param(c, "id");
    let beforeNumber: number | undefined;
    const rawAfter = c.req.query("after");
    if (rawAfter !== undefined) {
      const [number] = decodeCursor(rawAfter, "v1", skillId, 3) ?? [];
      if (!number || !/^[1-9]\d{0,9}$/.test(number)) return fail(c, "invalid_input");
      beforeNumber = Number(number);
    }
    const page = await listSkillVersions(deps.client, device.workspaceId, skillId, {
      limit,
      ...(beforeNumber === undefined ? {} : { beforeNumber }),
    });
    if (typeof page === "string") return fail(c, page);
    const last = page.items.at(-1);
    return c.json({
      items: page.items,
      nextCursor: page.hasMore && last ? encodeCursor(["v1", skillId, last.number]) : null,
    });
  });

  routes.get("/skill-versions/:id", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const version = await getSkillVersion(deps.client, device.workspaceId, param(c, "id"));
    return typeof version === "string" ? fail(c, version) : c.json(version);
  });

  // ── Escrita ───────────────────────────────────────────────────────────────────────────────────────────────────

  routes.post("/skills", (c) =>
    mutate(
      c,
      MAX_CREATE_BODY_BYTES,
      (raw) => packageOf(decodeSkillCreateRequest(raw).content),
      async (tx, workspaceId, pkg) => {
        const skill = await createSkill(tx, workspaceId, pkg);
        if (typeof skill === "string") return skill;
        return {
          status: 201,
          response: skill as unknown as Record<string, unknown>,
          action: "skill.created",
          target: `skill:${skill.id}`,
          purpose: "version.1",
          event: skillChanged(skill),
        };
      },
    ),
  );

  routes.patch("/skills/:id", (c) =>
    mutate(c, MAX_SMALL_BODY_BYTES, decodeSkillPatchRequest, async (tx, workspaceId, body) => {
      const result = await patchSkill(tx, workspaceId, param(c, "id"), body);
      if (typeof result === "string") return result;
      const { skill, change } = result;
      return {
        status: 200,
        response: skill as unknown as Record<string, unknown>,
        action:
          change === "archived" ? "skill.archived" : change === "unarchived" ? "skill.unarchived" : "skill.patched",
        target: `skill:${skill.id}`,
        purpose: "skill",
        ...(change ? { event: skillChanged(skill) } : {}),
      };
    }),
  );

  routes.post("/skills/:id/versions", (c) =>
    mutate(
      c,
      MAX_VERSION_BODY_BYTES,
      (raw) => {
        const body = decodeSkillVersionCreateRequest(raw);
        return { version: body.version, note: body.note?.trim(), pkg: packageOf(body.content, body.files) };
      },
      async (tx, workspaceId, body) => {
        const result = await addSkillVersion(tx, workspaceId, param(c, "id"), body);
        if (result === "name_mismatch") return { reason: "skill.name_mismatch" };
        if (typeof result === "string") return result;
        const number = result.skill.currentVersion?.number ?? 0;
        return {
          status: 201,
          response: result.skill as unknown as Record<string, unknown>,
          action: "skill.version.published",
          target: `skill:${result.skill.id}`,
          purpose: `version.${number}`,
          event: skillChanged(result.skill),
        };
      },
    ),
  );

  routes.post("/skills/:id/current", (c) =>
    mutate(c, MAX_SMALL_BODY_BYTES, decodeSkillSetCurrentRequest, async (tx, workspaceId, body) => {
      const skill = await setCurrentSkillVersion(tx, workspaceId, param(c, "id"), {
        version: body.version,
        versionId: body.versionId.toLowerCase(),
      });
      if (typeof skill === "string") return skill;
      return {
        status: 200,
        response: skill as unknown as Record<string, unknown>,
        action: "skill.current.changed",
        target: `skill:${skill.id}`,
        purpose: `version.${skill.currentVersion?.number ?? 0}`,
        event: skillChanged(skill),
      };
    }),
  );

  // ── Ligação aos bots ──────────────────────────────────────────────────────────────────────────────────────────

  routes.get("/bots/:id/skills", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (!queryAllowed(c, ["after", "limit"])) return fail(c, "invalid_input");
    const limit = parseLimit(c.req.query("limit"));
    if (limit === null) return fail(c, "invalid_input");
    const botId = param(c, "id");
    let after: { name: string; id: string } | undefined;
    const rawAfter = c.req.query("after");
    if (rawAfter !== undefined) {
      const [name, id] = decodeCursor(rawAfter, "b1", botId, 4) ?? [];
      if (!name || !id || !UUID.test(id)) return fail(c, "invalid_input");
      after = { name, id: id.toLowerCase() };
    }
    const page = await listBotSkills(
      deps.client,
      { workspaceId: device.workspaceId, botId },
      { limit, ...(after ? { after } : {}) },
    );
    if (typeof page === "string") return fail(c, page);
    const last = page.items.at(-1);
    return c.json({
      items: page.items,
      nextCursor: page.hasMore && last ? encodeCursor(["b1", botId, last.name, last.skillId]) : null,
    });
  });

  routes.put("/bots/:id/skills/:skillId", (c) =>
    mutate(c, MAX_SMALL_BODY_BYTES, decodeBotSkillPutRequest, async (tx, workspaceId, body) => {
      const botId = param(c, "id");
      const result = await putBotSkill(
        tx,
        { workspaceId, botId, skillId: param(c, "skillId") },
        body.pinnedVersionId === undefined ? body : { ...body, pinnedVersionId: body.pinnedVersionId.toLowerCase() },
      );
      if (typeof result === "string") return result;
      return {
        status: 200,
        response: result.botSkill as unknown as Record<string, unknown>,
        action: "bot.skill.updated",
        target: `skill:${result.botSkill.skillId}`,
        purpose: result.botSkill.enabled ? "enabled" : "disabled",
        botId,
        event: { type: "bot.changed", data: { botId, status: result.botStatus } },
      };
    }),
  );

  routes.delete("/bots/:id/skills/:skillId", (c) =>
    mutate(
      c,
      0,
      () => null,
      async (tx, workspaceId) => {
        const botId = param(c, "id");
        const skillId = param(c, "skillId");
        const result = await deleteBotSkill(tx, { workspaceId, botId, skillId });
        if (typeof result === "string") return result;
        return {
          status: 204,
          response: {},
          action: "bot.skill.removed",
          target: `skill:${skillId}`,
          purpose: "skill",
          botId,
          event: { type: "bot.changed", data: { botId, status: result.botStatus } },
        };
      },
    ),
  );

  return routes;
}
