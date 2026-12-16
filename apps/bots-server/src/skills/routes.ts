/**
 * Rotas de skills, versões e ligação aos bots (docs/contracts/bots-rpc.md §M4 · Skills; spec M4-08; issue #304).
 *
 * Só o dono, por um dispositivo autenticado, cria, publica, volta versão, arquiva e liga skills a bots. Toda mutação
 * exige `Idempotency-Key` UUID, confere `version` (409 se divergir) e grava `lockAuditChain` + `appendAudit` e o evento
 * na mesma transação. A auditoria guarda ids e números de versão, nunca o conteúdo. Pacote inválido responde
 * `invalid_input` com `error.reason` (lista fechada de {@link SkillRejectReason}), sem o valor recusado.
 *
 * Importação (#305): `POST /skills/import/zip` (corpo binário) e `POST /skills/import/github` (`{url}`) leem e validam
 * o pacote inteiro ANTES da transação (o GitHub pela `guarded-fetch`, com o token master só para repositório privado)
 * e gravam uma versão `staged`; só `POST /skill-versions/:id/publish` a torna atual. A auditoria guarda a origem
 * (`zip` ou `github`) e números de versão, nunca o link, o conteúdo ou o token.
 */
import { createHash } from "node:crypto";
import { type Context, Hono } from "hono";
import {
  decodeBotSkillPutRequest,
  decodeSkillCreateRequest,
  decodeSkillGithubImportRequest,
  decodeSkillPatchRequest,
  decodeSkillSetCurrentRequest,
  decodeSkillVersionCreateRequest,
  decodeSkillVersionPublishRequest,
  SKILL_IMPORT_LIMITS,
  SKILL_LIMITS,
  SKILL_ZIP_CONTENT_TYPES,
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
import type { GuardedFetch } from "../net/guarded-fetch.ts";
import type { VaultResolver } from "../vault/resolve.ts";
import { type GithubImport, importGithubSkill } from "./github.ts";
import { buildEditorPackage, type SkillPackage, SkillValidationError } from "./parse.ts";
import {
  addSkillVersion,
  createSkill,
  deleteBotSkill,
  discardSkillVersion,
  getSkill,
  getSkillVersion,
  listBotSkills,
  listSkills,
  listSkillVersions,
  patchSkill,
  publishSkillVersion,
  putBotSkill,
  type SkillStoreError,
  setCurrentSkillVersion,
  stageImportedVersion,
} from "./store.ts";
import { readSkillZip } from "./zip.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR = /^[A-Za-z0-9_-]{1,256}$/;
/** `POST /skills`: um `SKILL.md` de até 1 MB, com folga para o escape do JSON. */
const MAX_CREATE_BODY_BYTES = 3 * 1024 * 1024;
/** `POST /skills/:id/versions`: até 5 MB de arquivos, com folga para o escape do JSON. */
const MAX_VERSION_BODY_BYTES = 12 * 1024 * 1024;
const MAX_SMALL_BODY_BYTES = 4096;

/** Leitura do GitHub para `POST /skills/import/github`. Sem isso, a rota responde `unavailable`. */
export interface SkillGithubDeps {
  /** Saída protegida (`createGuardedFetch`): toda chamada ao GitHub passa por ela. */
  fetch: GuardedFetch;
  /** Token master (`github_master`) para repositório privado, resolvido pelo dispositivo do dono. */
  vault?: Pick<VaultResolver, "resolveForProxy">;
}

export interface SkillRoutesDeps {
  client: SqlClient;
  webOrigin: string | undefined;
  hub?: RealtimeHub;
  github?: SkillGithubDeps;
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
  // GitHub fora do ar, limite de taxa ou destino recusado pela saída protegida: tente de novo depois.
  if (reason === "skill.github_unavailable") {
    const body = errorBody("unavailable");
    return c.json({ error: { ...body.error, reason } }, 503);
  }
  const body = errorBody("invalid_input");
  return c.json({ error: { ...body.error, reason } }, 400);
}

/** Corpo binário até `max` bytes; `null` se passar ou falhar. */
async function readBytesLimited(req: Request, max: number): Promise<Uint8Array | null> {
  if (req.body === null) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const sha256Of = (bytes: Uint8Array) => new Uint8Array(createHash("sha256").update(bytes).digest());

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
    options: { emptyBody?: boolean } = {},
  ) {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key");
    if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, maxBytes);
    if (raw === null || (c.req.method === "DELETE" ? raw !== "" : raw === "" && !options.emptyBody))
      return fail(c, "invalid_input");
    let body: T;
    try {
      body = decode(raw ? JSON.parse(raw) : null);
    } catch (error) {
      if (error instanceof SkillValidationError) return rejected(c, error.reason);
      return fail(c, "invalid_input");
    }
    return commit(c, device, key, hashBody(raw), (tx, workspaceId) => apply(tx, workspaceId, body));
  }

  type Device = { workspaceId: string; deviceId: string };

  const idemFor = (c: Context, device: Device, key: string, bodyHash: Uint8Array) => ({
    workspaceId: device.workspaceId,
    actorKey: device.deviceId,
    operation: `${c.req.method} ${c.req.path.toLowerCase()}`,
    key,
    bodyHash,
  });

  /** Na mesma transação: chave de idempotência, mudança, auditoria, evento e resposta guardada. */
  async function commit(
    c: Context,
    device: Device,
    key: string,
    bodyHash: Uint8Array,
    apply: (tx: SqlExecutor, workspaceId: string) => Promise<MutationResult>,
  ) {
    const { workspaceId, deviceId } = device;
    const idem = idemFor(c, device, key, bodyHash);
    let notify = false;
    const response = await deps.client.transaction(async (tx) => {
      // Serializa também a consulta da chave para repetições concorrentes.
      await lockAuditChain(tx, workspaceId);
      const prior = await lookupIdempotency(tx, idem);
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit")
        return prior.status === 204 ? c.body(null, 204) : c.json(prior.response, prior.status as 200 | 201);
      const result = await apply(tx, workspaceId);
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

  // ── Importação (#305) ─────────────────────────────────────────────────────────────────────────────────────────

  /** Grava a versão `staged` e devolve a prévia (201). */
  const stage =
    (pkg: SkillPackage, source: { kind: "zip" } | { kind: "github"; ref: string }) =>
    async (tx: SqlExecutor, workspaceId: string): Promise<MutationResult> => {
      const preview = await stageImportedVersion(tx, workspaceId, pkg, source);
      if (typeof preview === "string") return preview;
      return {
        status: 201,
        response: preview as unknown as Record<string, unknown>,
        action: "skill.version.staged",
        target: `skill:${preview.skillId}`,
        purpose: `${source.kind}.version.${preview.number}`,
        event: {
          type: "skill.changed",
          data: { skillId: preview.skillId, currentVersionId: preview.diffFromCurrent?.from.id ?? null },
        },
      };
    };

  /** `Idempotency-Key` UUID da importação, sem parâmetro de consulta; `null` se inválida. */
  const importKey = (c: Context) => {
    const key = c.req.header("idempotency-key");
    return key && UUID.test(key) && Object.keys(c.req.query()).length === 0 ? key : null;
  };

  routes.post("/skills/import/zip", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const key = importKey(c);
    if (!key) return fail(c, "invalid_input");
    const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!(SKILL_ZIP_CONTENT_TYPES as readonly string[]).includes(type)) return fail(c, "invalid_input");
    const bytes = await readBytesLimited(c.req.raw, SKILL_IMPORT_LIMITS.zipBytes);
    if (bytes === null) return rejected(c, "skill.zip_too_large");
    if (bytes.byteLength === 0) return fail(c, "invalid_input");
    let pkg: SkillPackage;
    try {
      pkg = readSkillZip(bytes);
    } catch (error) {
      return rejected(c, error instanceof SkillValidationError ? error.reason : "skill.invalid_zip");
    }
    return commit(c, device, key, sha256Of(bytes), stage(pkg, { kind: "zip" }));
  });

  /** Token master do GitHub pela concessão do dono (`ade`), resolvido e auditado pelo cofre; `null` sem token. */
  async function githubToken(workspaceId: string, deviceToken: string): Promise<string | null> {
    const vault = deps.github?.vault;
    if (!vault) return null;
    const [secret] = await deps.client.query<{ id: string }>(
      `SELECT s.id FROM vault_secret s JOIN vault_grant g
          ON g.workspace_id = s.workspace_id AND g.secret_id = s.id AND g.purpose = s.purpose
        WHERE s.workspace_id = $1 AND s.type = 'github_token' AND s.purpose = 'github_master'
          AND s.revoked_at IS NULL AND g.ade
        ORDER BY s.id LIMIT 1`,
      [workspaceId],
    );
    if (!secret) return null;
    const resolved = await vault.resolveForProxy({ kind: "check", provider: "github", token: deviceToken }, secret.id);
    return typeof resolved === "string" || !resolved.value ? null : resolved.value;
  }

  routes.post("/skills/import/github", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const key = importKey(c);
    if (!key) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, MAX_SMALL_BODY_BYTES);
    if (raw === null || raw === "") return fail(c, "invalid_input");
    let url: string;
    try {
      url = decodeSkillGithubImportRequest(JSON.parse(raw)).url;
    } catch {
      return fail(c, "invalid_input");
    }
    const github = deps.github;
    if (!github) return fail(c, "unavailable");
    // Repetição da mesma chave: a resposta guardada volta sem ir ao GitHub de novo.
    const prior = await lookupIdempotency(deps.client, idemFor(c, device, key, hashBody(raw)));
    if (prior.kind === "conflict") return fail(c, "conflict");
    if (prior.kind === "hit") return c.json(prior.response, prior.status as 201);
    const deviceToken = readBearer(c.req.header("authorization")) ?? "";
    let imported: GithubImport;
    try {
      imported = await importGithubSkill(
        {
          fetch: github.fetch,
          ...(github.vault ? { token: () => githubToken(device.workspaceId, deviceToken) } : {}),
        },
        url,
      );
    } catch (error) {
      return rejected(c, error instanceof SkillValidationError ? error.reason : "skill.github_unavailable");
    }
    return commit(c, device, key, hashBody(raw), stage(imported.pkg, { kind: "github", ref: imported.sourceRef }));
  });

  routes.post("/skill-versions/:id/publish", (c) =>
    mutate(c, MAX_SMALL_BODY_BYTES, decodeSkillVersionPublishRequest, async (tx, workspaceId, body) => {
      const result = await publishSkillVersion(tx, workspaceId, param(c, "id"), body);
      if (typeof result === "string") return result;
      return {
        status: 200,
        response: result.skill as unknown as Record<string, unknown>,
        action: "skill.version.published",
        target: `skill:${result.skill.id}`,
        purpose: `version.${result.number}`,
        event: skillChanged(result.skill),
      };
    }),
  );

  routes.post("/skill-versions/:id/discard", (c) =>
    mutate(
      c,
      MAX_SMALL_BODY_BYTES,
      (raw) => {
        // Sem corpo ou `{}`.
        if (raw !== null && (typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length > 0))
          throw new Error("body");
        return null;
      },
      async (tx, workspaceId) => {
        const versionId = param(c, "id");
        const result = await discardSkillVersion(tx, workspaceId, versionId);
        if (typeof result === "string") return result;
        return {
          status: 204,
          response: {},
          action: "skill.version.discarded",
          target: `skill:${result.skillId}`,
          purpose: result.skill ? "staged" : "skill.removed",
          event: {
            type: "skill.changed",
            data: { skillId: result.skillId, currentVersionId: result.skill?.currentVersion?.id ?? null },
          },
        };
      },
      { emptyBody: true },
    ),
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
