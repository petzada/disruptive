/**
 * Persistência e transições transacionais de pedidos de chave (`secret.use`, spec M2-08, issue #224).
 *
 * Garantias:
 * - Nunca persiste valores de segredos (nem em claro nem cifrados) — apenas vínculo de escopo, finalidade e versão.
 * - Transições sob `SELECT ... FOR UPDATE` com controle otimista de `version` e expiração pelo relógio do servidor.
 * - Resolução confere finalidade do segredo, autorização do dono, cobertura mínima do pedido e ausência de ampliação
 *   de escopo (`allBots`, `ade` ou outros bots/projetos que não estavam previamente concedidos).
 * - Mesma resolução repetida é idempotente; decisão concorrente divergente ou versão desatualizada retorna conflito (409).
 * - Criação, resolução, recusa e expiração gravam evento `key-request.changed` e auditoria encadeada na mesma transação.
 */
import { type AuditAppendInput, type AuditRecord, appendAudit } from "../audit/chain.ts";
import { lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import { redact } from "../memory/embeddings.ts";
import type { PendingKeyRequest, VerifiedRunScope } from "../tools/gateway.ts";
import type { Access, Purpose, Secret } from "../vault/client.ts";

/** Validade inicial padrão de um pedido de chave (15 minutos). */
export const KEY_REQUEST_TTL_MS = 15 * 60_000;

export type KeyRequestState = "pending" | "resolved" | "denied" | "expired" | "cancelled";

export type AuditRecorder = (tx: SqlExecutor, input: AuditAppendInput) => Promise<AuditRecord>;

/** Cartão retornado pelo contrato HTTP (sem nenhum valor de segredo). */
export interface KeyRequestCard {
  id: string;
  botId: string;
  projectId: string;
  runId: string;
  purpose: Purpose;
  state: KeyRequestState;
  version: number;
  expiresAt: string;
  secretName?: string;
  secretId?: string;
  access?: Access;
}

/** Registro completo interno de um pedido de chave (nunca contém valor). */
export interface KeyRequestRecord extends KeyRequestCard {
  workspaceId: string;
  conversationId: string;
  sessionId: string;
  callId: string;
  requestedSecretId?: string;
  createdAt: string;
  resolvedAt?: string;
  resolvedByMemberId?: string;
  resolvedByDeviceId?: string;
  resumedAt?: string;
}

export interface KeyRequestRow extends Record<string, unknown> {
  id: string;
  workspace_id: string;
  bot_id: string;
  project_id: string;
  conversation_id: string;
  run_id: string;
  session_id: string;
  call_id: string;
  purpose: Purpose;
  secret_name: string | null;
  requested_secret_id: string | null;
  state: KeyRequestState;
  version: number;
  created_at: Date | string;
  expires_at: Date | string;
  resolved_at: Date | string | null;
  resolved_by_member_id: string | null;
  resolved_by_device_id: string | null;
  resolved_secret_id: string | null;
  resolved_access: Access | null;
  resumed_at: Date | string | null;
}

export const KEY_REQUEST_COLUMNS = `
  id, workspace_id, bot_id, project_id, conversation_id, run_id, session_id, call_id,
  purpose, secret_name, requested_secret_id, state, version, created_at, expires_at,
  resolved_at, resolved_by_member_id, resolved_by_device_id, resolved_secret_id,
  resolved_access, resumed_at
`;

function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** Classificação de finalidade compatível com `apps/bots-server/src/vault/store.ts`. */
function classifySecretPurpose(type: Secret["type"], name: string): Purpose {
  if (type === "github_token") return "github_master";
  if (name.toLowerCase() === "cloudflare_master") return "cloudflare_master";
  return type === "oauth" ? "oauth" : "environment";
}

export function normalizeAccess(access: Access): Access {
  return {
    botIds: [...new Set(access.botIds.map((id) => id.toLowerCase()))].sort(),
    projectIds: [...new Set(access.projectIds.map((id) => id.toLowerCase()))].sort(),
    allBots: Boolean(access.allBots),
    ade: Boolean(access.ade),
  };
}

export function accessEquals(a: Access, b: Access): boolean {
  const na = normalizeAccess(a);
  const nb = normalizeAccess(b);
  if (na.allBots !== nb.allBots || na.ade !== nb.ade) return false;
  if (na.botIds.length !== nb.botIds.length || na.projectIds.length !== nb.projectIds.length) return false;
  return (
    na.botIds.every((id, idx) => id === nb.botIds[idx]) && na.projectIds.every((id, idx) => id === nb.projectIds[idx])
  );
}

export function isProxyOnlyPurpose(purpose: Purpose): boolean {
  return purpose === "github_master" || purpose === "cloudflare_master";
}

/**
 * Payload seguro devolvido no `tool.result` do canal de máquina quando uma chamada `secret.use`
 * é autorizada e retomada. Nunca contém valor em claro nem texto cifrado: o segredo real entra
 * somente por injeção autorizada do Vault ou pelo proxy do servidor (`docs/contracts/bots-rpc.md`).
 */
export interface SecretUseToolResult {
  readonly authorized: true;
  readonly secretId: string;
  readonly purpose: Purpose;
  readonly version: number;
  readonly delivery: "vault_injection" | "proxy";
}

export function buildSecretUseToolResult(secretId: string, purpose: Purpose, version: number): SecretUseToolResult {
  return {
    authorized: true,
    secretId: secretId.toLowerCase(),
    purpose,
    version,
    delivery: isProxyOnlyPurpose(purpose) ? "proxy" : "vault_injection",
  };
}

export function toKeyRequestCard(row: KeyRequestRow): KeyRequestCard {
  const card: KeyRequestCard = {
    id: row.id.toLowerCase(),
    botId: row.bot_id.toLowerCase(),
    projectId: row.project_id.toLowerCase(),
    runId: row.run_id.toLowerCase(),
    purpose: row.purpose,
    state: row.state,
    version: Number(row.version),
    expiresAt: toIso(row.expires_at),
  };
  if (row.secret_name !== null) card.secretName = row.secret_name;
  if (row.resolved_secret_id !== null) card.secretId = row.resolved_secret_id.toLowerCase();
  if (row.resolved_access !== null) card.access = normalizeAccess(row.resolved_access);
  return card;
}

export function toKeyRequestRecord(row: KeyRequestRow): KeyRequestRecord {
  const rec: KeyRequestRecord = {
    ...toKeyRequestCard(row),
    workspaceId: row.workspace_id.toLowerCase(),
    conversationId: row.conversation_id.toLowerCase(),
    sessionId: row.session_id.toLowerCase(),
    callId: row.call_id,
    createdAt: toIso(row.created_at),
  };
  if (row.requested_secret_id !== null) rec.requestedSecretId = row.requested_secret_id.toLowerCase();
  if (row.resolved_at !== null) rec.resolvedAt = toIso(row.resolved_at);
  if (row.resolved_by_member_id !== null) rec.resolvedByMemberId = row.resolved_by_member_id.toLowerCase();
  if (row.resolved_by_device_id !== null) rec.resolvedByDeviceId = row.resolved_by_device_id.toLowerCase();
  if (row.resumed_at !== null) rec.resumedAt = toIso(row.resumed_at);
  return rec;
}

function sanitizeSecretName(name: string | undefined): string | null {
  if (name === undefined) return null;
  const clean = redact(name).replace(/\s+/g, " ").trim().slice(0, 128);
  return clean.length > 0 ? clean : null;
}

/**
 * Confere se já existe concessão ativa no Vault para a chamada `secret.use` (sem ler `ciphertext` nem abrir valor).
 */
export async function checkExistingSecretGrant(
  sql: SqlExecutor,
  input: {
    readonly scope: VerifiedRunScope;
    readonly purpose: Purpose;
    readonly secretId?: string;
    readonly secretName?: string;
  },
): Promise<SecretUseToolResult | null> {
  if (input.secretId === undefined && input.secretName === undefined) return null;
  const rows = await sql.query<{ id: string; version: number }>(
    `SELECT s.id, s.version
       FROM vault_secret s
       JOIN vault_grant g
         ON g.workspace_id = s.workspace_id
        AND g.secret_id = s.id
        AND g.purpose = $2
      WHERE s.workspace_id = $1
        AND s.revoked_at IS NULL
        AND s.purpose = $2
        AND (s.type <> 'github_token' OR s.purpose = 'github_master')
        AND ($3::uuid IS NULL OR s.id = $3::uuid)
        AND ($4::text IS NULL OR lower(s.name) = lower($4))
        AND (g.bot_id = $5 OR g.project_id = $6 OR g.all_bots)
      ORDER BY s.created_at ASC, s.id ASC
      LIMIT 1`,
    [
      input.scope.workspaceId,
      input.purpose,
      input.secretId ?? null,
      input.secretName ?? null,
      input.scope.botId,
      input.scope.projectId,
    ],
  );
  const match = rows[0];
  if (match === undefined) return null;
  return buildSecretUseToolResult(match.id, input.purpose, Number(match.version));
}

/**
 * Persiste um pedido de chave pendente dentro da transação do gateway (`onPending`),
 * emitindo `key-request.changed` e registrando auditoria sem nenhum valor.
 */
export async function insertPendingKeyRequest(
  tx: SqlExecutor,
  pending: PendingKeyRequest,
  opts: {
    ttlMs?: number;
    now?: Date;
    recordAudit?: AuditRecorder;
  } = {},
): Promise<KeyRequestRecord> {
  const ttlMs = opts.ttlMs ?? KEY_REQUEST_TTL_MS;
  const createdAt = opts.now ?? new Date(pending.createdAt);
  const expiresAt = new Date(createdAt.getTime() + ttlMs);
  const writeAudit = opts.recordAudit ?? appendAudit;

  const [row] = await tx.query<KeyRequestRow>(
    `INSERT INTO key_request
       (id, workspace_id, bot_id, project_id, conversation_id, run_id, session_id, call_id,
        purpose, secret_name, requested_secret_id, state, version, created_at, expires_at)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, 'pending', 1, $12::timestamptz, $13::timestamptz)
     RETURNING ${KEY_REQUEST_COLUMNS}`,
    [
      pending.id,
      pending.workspaceId,
      pending.botId,
      pending.projectId,
      pending.conversationId,
      pending.runId,
      pending.sessionId,
      pending.callId,
      pending.purpose,
      sanitizeSecretName(pending.secretName),
      pending.requestedSecretId ?? null,
      createdAt.toISOString(),
      expiresAt.toISOString(),
    ],
  );
  if (row === undefined) throw new Error("key_request_insert");

  await appendEvent(tx, pending.workspaceId, "key-request.changed", {
    id: row.id.toLowerCase(),
    runId: row.run_id.toLowerCase(),
    state: "pending",
  });

  await writeAudit(tx, {
    workspaceId: pending.workspaceId,
    actor: { type: "bot", id: pending.botId },
    botId: pending.botId,
    action: "key_request.created",
    target: `key_request:${row.id.toLowerCase()}`,
    purpose: pending.purpose,
    result: "blocked",
    createdAt,
  });

  return toKeyRequestRecord(row);
}

export async function getKeyRequestRecord(
  sql: SqlExecutor,
  workspaceId: string,
  keyRequestId: string,
): Promise<KeyRequestRecord | undefined> {
  const [row] = await sql.query<KeyRequestRow>(
    `SELECT ${KEY_REQUEST_COLUMNS}
       FROM key_request
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, keyRequestId],
  );
  return row ? toKeyRequestRecord(row) : undefined;
}

export async function getKeyRequestCard(
  sql: SqlExecutor,
  workspaceId: string,
  keyRequestId: string,
): Promise<KeyRequestCard | undefined> {
  const [row] = await sql.query<KeyRequestRow>(
    `SELECT ${KEY_REQUEST_COLUMNS}
       FROM key_request
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, keyRequestId],
  );
  return row ? toKeyRequestCard(row) : undefined;
}

export interface ListKeyRequestsOptions {
  state?: KeyRequestState;
  botId?: string;
  projectId?: string;
  runId?: string;
  after?: { createdAt: string; id: string };
  limit: number;
}

export async function listKeyRequests(
  sql: SqlExecutor,
  workspaceId: string,
  options: ListKeyRequestsOptions,
): Promise<{ items: KeyRequestCard[]; hasMore: boolean; lastCreatedAt?: string }> {
  const params: unknown[] = [workspaceId];
  const clauses = ["workspace_id = $1"];

  if (options.state !== undefined) {
    params.push(options.state);
    clauses.push(`state = $${params.length}`);
  }
  if (options.botId !== undefined) {
    params.push(options.botId);
    clauses.push(`bot_id = $${params.length}`);
  }
  if (options.projectId !== undefined) {
    params.push(options.projectId);
    clauses.push(`project_id = $${params.length}`);
  }
  if (options.runId !== undefined) {
    params.push(options.runId);
    clauses.push(`run_id = $${params.length}`);
  }
  if (options.after !== undefined) {
    params.push(options.after.createdAt, options.after.id);
    clauses.push(`(created_at, id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }

  params.push(options.limit + 1);
  const rows = await sql.query<KeyRequestRow>(
    `SELECT ${KEY_REQUEST_COLUMNS}
       FROM key_request
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ASC, id ASC
      LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.length > options.limit;
  const page = hasMore ? rows.slice(0, options.limit) : rows;
  const lastRow = page.at(-1);
  return {
    items: page.map(toKeyRequestCard),
    hasMore,
    ...(lastRow !== undefined ? { lastCreatedAt: toIso(lastRow.created_at) } : {}),
  };
}

/**
 * Expira pedidos de chave pendentes cujo `expires_at <= now` (relógio do servidor),
 * emitindo `key-request.changed` e auditando na mesma transação.
 */
export async function expireOverdueKeyRequests(
  client: SqlClient,
  opts: {
    workspaceId?: string;
    keyRequestId?: string;
    now?: Date;
    recordAudit?: AuditRecorder;
  } = {},
): Promise<KeyRequestRecord[]> {
  const at = opts.now ?? new Date();
  const writeAudit = opts.recordAudit ?? appendAudit;
  return client.transaction(async (tx) => {
    const params: unknown[] = [at.toISOString()];
    const clauses = ["state = 'pending'", "expires_at <= $1::timestamptz"];
    if (opts.workspaceId !== undefined) {
      params.push(opts.workspaceId);
      clauses.push(`workspace_id = $${params.length}`);
    }
    if (opts.keyRequestId !== undefined) {
      params.push(opts.keyRequestId);
      clauses.push(`id = $${params.length}`);
    }

    const rows = await tx.query<KeyRequestRow>(
      `SELECT ${KEY_REQUEST_COLUMNS}
         FROM key_request
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at ASC, id ASC
        FOR UPDATE`,
      params,
    );

    const expired: KeyRequestRecord[] = [];
    for (const row of rows) {
      const [updated] = await tx.query<KeyRequestRow>(
        `UPDATE key_request
            SET state = 'expired',
                version = version + 1,
                resolved_at = $3::timestamptz
          WHERE workspace_id = $1 AND id = $2 AND state = 'pending'
          RETURNING ${KEY_REQUEST_COLUMNS}`,
        [row.workspace_id, row.id, at.toISOString()],
      );
      if (updated === undefined) continue;
      await appendEvent(tx, updated.workspace_id.toLowerCase(), "key-request.changed", {
        id: updated.id.toLowerCase(),
        runId: updated.run_id.toLowerCase(),
        state: "expired",
      });
      await writeAudit(tx, {
        workspaceId: updated.workspace_id.toLowerCase(),
        actor: { type: "system", id: "key-request-service" },
        botId: updated.bot_id.toLowerCase(),
        action: "key_request.expired",
        target: `key_request:${updated.id.toLowerCase()}`,
        purpose: updated.purpose,
        result: "denied",
        createdAt: at,
      });
      expired.push(toKeyRequestRecord(updated));
    }
    return expired;
  });
}

export interface IdempotencyInput {
  readonly operation: string;
  readonly key: string;
  readonly bodyHash: Uint8Array;
}

export type ResolveKeyRequestTxResult =
  | { readonly ok: true; readonly keyRequest: KeyRequestRecord; readonly changed: boolean }
  | {
      readonly ok: true;
      readonly idempotentResponse: Record<string, unknown>;
      readonly status: number;
      readonly changed: false;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "not_found"
        | "secret_not_found"
        | "conflict"
        | "expired"
        | "device_revoked"
        | "forbidden"
        | "purpose_mismatch"
        | "insufficient_scope"
        | "scope_expansion";
      readonly changed: boolean;
      readonly keyRequest?: KeyRequestRecord;
    };

async function readSecretAccessTx(
  tx: SqlExecutor,
  workspaceId: string,
  secretId: string,
  purpose: Purpose,
): Promise<Access> {
  const rows = await tx.query<{
    bot_id: string | null;
    project_id: string | null;
    all_bots: boolean;
    ade: boolean;
  }>(
    `SELECT bot_id, project_id, all_bots, ade
       FROM vault_grant
      WHERE workspace_id = $1 AND secret_id = $2 AND purpose = $3
      FOR SHARE`,
    [workspaceId, secretId, purpose],
  );
  const botIds: string[] = [];
  const projectIds: string[] = [];
  let allBots = false;
  let ade = false;
  for (const r of rows) {
    if (r.bot_id !== null) botIds.push(r.bot_id.toLowerCase());
    if (r.project_id !== null) projectIds.push(r.project_id.toLowerCase());
    if (r.all_bots) allBots = true;
    if (r.ade) ade = true;
  }
  return normalizeAccess({ botIds, projectIds, allBots, ade });
}

/**
 * Resolve um pedido de chave em transação com `SELECT ... FOR UPDATE`:
 * - Confere dispositivo ativo e papel `owner`.
 * - Avalia expiração pelo relógio do servidor.
 * - Exige `version` exata; resolução idêntica repetida é idempotente; divergente retorna `conflict` (409).
 * - Confere existência e finalidade do segredo (`secret.purpose === key_request.purpose`).
 * - Exige cobertura do pedido (`botId`, `projectId` ou `allBots` já existente) e bloqueia ampliação de escopo
 *   (`allBots`, `ade` ou outros bots/projetos que não estavam previamente concedidos).
 * - Concede o escopo mínimo pedido em `vault_grant`, emite `key-request.changed` e grava auditoria sem valor.
 */
export async function resolveKeyRequestTx(
  client: SqlClient,
  input: {
    workspaceId: string;
    keyRequestId: string;
    memberId: string;
    deviceId: string;
    secretId: string;
    access: Access;
    version: number;
    idempotency?: IdempotencyInput;
    now?: Date;
    recordAudit?: AuditRecorder;
  },
): Promise<ResolveKeyRequestTxResult> {
  const at = input.now ?? new Date();
  const writeAudit = input.recordAudit ?? appendAudit;
  const requestedSecretId = input.secretId.toLowerCase();
  const requestedAccess = normalizeAccess(input.access);

  return client.transaction(async (tx) => {
    if (input.idempotency !== undefined) {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [input.deviceId + input.idempotency.key]);
      const prior = await lookupIdempotency(tx, {
        workspaceId: input.workspaceId,
        actorKey: input.deviceId,
        operation: input.idempotency.operation,
        key: input.idempotency.key,
        bodyHash: input.idempotency.bodyHash,
      });
      if (prior.kind === "conflict") return { ok: false, reason: "conflict", changed: false };
      if (prior.kind === "hit") {
        return { ok: true, idempotentResponse: prior.response, status: prior.status, changed: false };
      }
    }

    const [dev] = await tx.query<{ id: string; revoked_at: Date | string | null; role: string }>(
      `SELECT d.id, d.revoked_at, m.role
         FROM device d
         JOIN member m ON m.workspace_id = d.workspace_id AND m.id = d.member_id
        WHERE d.workspace_id = $1 AND d.id = $2 AND d.member_id = $3
        FOR SHARE`,
      [input.workspaceId, input.deviceId, input.memberId],
    );
    if (dev === undefined || dev.revoked_at !== null) {
      return { ok: false, reason: "device_revoked", changed: false };
    }
    if (dev.role !== "owner") {
      return { ok: false, reason: "forbidden", changed: false };
    }

    const [row] = await tx.query<KeyRequestRow>(
      `SELECT ${KEY_REQUEST_COLUMNS}
         FROM key_request
        WHERE workspace_id = $1 AND id = $2
        FOR UPDATE`,
      [input.workspaceId, input.keyRequestId],
    );
    if (row === undefined) {
      return { ok: false, reason: "not_found", changed: false };
    }

    const rowVersion = Number(row.version);

    if (row.state === "pending" && toDate(row.expires_at).getTime() <= at.getTime()) {
      const [expired] = await tx.query<KeyRequestRow>(
        `UPDATE key_request
            SET state = 'expired',
                version = version + 1,
                resolved_at = $3::timestamptz
          WHERE workspace_id = $1 AND id = $2 AND state = 'pending'
          RETURNING ${KEY_REQUEST_COLUMNS}`,
        [input.workspaceId, input.keyRequestId, at.toISOString()],
      );
      if (expired === undefined) throw new Error("key_request_expire");
      await appendEvent(tx, input.workspaceId, "key-request.changed", {
        id: expired.id.toLowerCase(),
        runId: expired.run_id.toLowerCase(),
        state: "expired",
      });
      await writeAudit(tx, {
        workspaceId: input.workspaceId,
        actor: { type: "system", id: "key-request-service" },
        botId: expired.bot_id.toLowerCase(),
        action: "key_request.expired",
        target: `key_request:${expired.id.toLowerCase()}`,
        purpose: expired.purpose,
        result: "denied",
        createdAt: at,
      });
      return { ok: false, reason: "expired", changed: true, keyRequest: toKeyRequestRecord(expired) };
    }

    if (row.state === "expired") {
      return { ok: false, reason: "expired", changed: false, keyRequest: toKeyRequestRecord(row) };
    }

    if (row.state === "denied" || row.state === "cancelled") {
      return { ok: false, reason: "conflict", changed: false, keyRequest: toKeyRequestRecord(row) };
    }

    if (row.state === "resolved") {
      const sameSecret = row.resolved_secret_id?.toLowerCase() === requestedSecretId;
      const sameAccess = row.resolved_access !== null && accessEquals(row.resolved_access, requestedAccess);
      const validVersion = input.version === rowVersion || input.version === rowVersion - 1;
      if (sameSecret && sameAccess && validVersion) {
        const record = toKeyRequestRecord(row);
        if (input.idempotency !== undefined) {
          await saveIdempotency(tx, {
            workspaceId: input.workspaceId,
            actorKey: input.deviceId,
            operation: input.idempotency.operation,
            key: input.idempotency.key,
            bodyHash: input.idempotency.bodyHash,
            status: 200,
            response: toKeyRequestCard(row) as unknown as Record<string, unknown>,
          });
        }
        return { ok: true, keyRequest: record, changed: false };
      }
      return { ok: false, reason: "conflict", changed: false, keyRequest: toKeyRequestRecord(row) };
    }

    // Estado atual: pending
    if (rowVersion !== input.version) {
      return { ok: false, reason: "conflict", changed: false, keyRequest: toKeyRequestRecord(row) };
    }

    const [secret] = await tx.query<Pick<Secret, "id" | "name" | "type" | "purpose" | "version">>(
      `SELECT id, name, type, purpose, version
         FROM vault_secret
        WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL
        FOR UPDATE`,
      [requestedSecretId, input.workspaceId],
    );
    if (secret === undefined) {
      return { ok: false, reason: "secret_not_found", changed: false };
    }

    const secretPurpose = secret.purpose ?? classifySecretPurpose(secret.type, secret.name);
    if (secretPurpose !== row.purpose) {
      await writeAudit(tx, {
        workspaceId: input.workspaceId,
        actor: { type: "device", id: input.deviceId },
        botId: row.bot_id.toLowerCase(),
        action: "key_request.resolve_denied",
        target: `key_request:${row.id.toLowerCase()}`,
        purpose: "purpose_mismatch",
        result: "denied",
        createdAt: at,
      });
      return { ok: false, reason: "purpose_mismatch", changed: false };
    }

    const botId = row.bot_id.toLowerCase();
    const projectId = row.project_id.toLowerCase();
    const existingAccess = await readSecretAccessTx(tx, input.workspaceId, requestedSecretId, secretPurpose);

    const coversRequest =
      requestedAccess.allBots ||
      requestedAccess.botIds.includes(botId) ||
      requestedAccess.projectIds.includes(projectId);
    if (!coversRequest) {
      await writeAudit(tx, {
        workspaceId: input.workspaceId,
        actor: { type: "device", id: input.deviceId },
        botId,
        action: "key_request.resolve_denied",
        target: `key_request:${row.id.toLowerCase()}`,
        purpose: "insufficient_scope",
        result: "denied",
        createdAt: at,
      });
      return { ok: false, reason: "insufficient_scope", changed: false };
    }

    const widensAllBots = requestedAccess.allBots && !existingAccess.allBots;
    const widensAde = requestedAccess.ade && !existingAccess.ade;
    const widensOtherBots = requestedAccess.botIds.some((id) => id !== botId && !existingAccess.botIds.includes(id));
    const widensOtherProjects = requestedAccess.projectIds.some(
      (id) => id !== projectId && !existingAccess.projectIds.includes(id),
    );
    if (widensAllBots || widensAde || widensOtherBots || widensOtherProjects) {
      await writeAudit(tx, {
        workspaceId: input.workspaceId,
        actor: { type: "device", id: input.deviceId },
        botId,
        action: "key_request.resolve_denied",
        target: `key_request:${row.id.toLowerCase()}`,
        purpose: "scope_expansion",
        result: "denied",
        createdAt: at,
      });
      return { ok: false, reason: "scope_expansion", changed: false };
    }

    // Concede apenas o escopo mínimo pedido (preservando concessões anteriores já existentes no segredo).
    if (requestedAccess.botIds.includes(botId) && !existingAccess.botIds.includes(botId)) {
      await tx.query(
        `INSERT INTO vault_grant (workspace_id, secret_id, purpose, bot_id, project_id, all_bots, ade)
         VALUES ($1, $2, $3, $4, NULL, false, false)
         ON CONFLICT DO NOTHING`,
        [input.workspaceId, requestedSecretId, secretPurpose, botId],
      );
    }
    if (requestedAccess.projectIds.includes(projectId) && !existingAccess.projectIds.includes(projectId)) {
      await tx.query(
        `INSERT INTO vault_grant (workspace_id, secret_id, purpose, bot_id, project_id, all_bots, ade)
         VALUES ($1, $2, $3, NULL, $4, false, false)
         ON CONFLICT DO NOTHING`,
        [input.workspaceId, requestedSecretId, secretPurpose, projectId],
      );
    }

    const [updated] = await tx.query<KeyRequestRow>(
      `UPDATE key_request
          SET state = 'resolved',
              version = version + 1,
              resolved_at = $3::timestamptz,
              resolved_by_member_id = $4,
              resolved_by_device_id = $5,
              resolved_secret_id = $6,
              resolved_access = $7::jsonb
        WHERE workspace_id = $1 AND id = $2 AND state = 'pending' AND version = $8
        RETURNING ${KEY_REQUEST_COLUMNS}`,
      [
        input.workspaceId,
        input.keyRequestId,
        at.toISOString(),
        input.memberId,
        input.deviceId,
        requestedSecretId,
        JSON.stringify(requestedAccess),
        input.version,
      ],
    );
    if (updated === undefined) {
      return { ok: false, reason: "conflict", changed: false };
    }

    await appendEvent(tx, input.workspaceId, "key-request.changed", {
      id: updated.id.toLowerCase(),
      runId: updated.run_id.toLowerCase(),
      state: "resolved",
    });

    await writeAudit(tx, {
      workspaceId: input.workspaceId,
      actor: { type: "device", id: input.deviceId },
      botId,
      action: "key_request.resolved",
      target: `key_request:${updated.id.toLowerCase()}`,
      purpose: updated.purpose,
      result: "allowed",
      createdAt: at,
    });

    if (input.idempotency !== undefined) {
      await saveIdempotency(tx, {
        workspaceId: input.workspaceId,
        actorKey: input.deviceId,
        operation: input.idempotency.operation,
        key: input.idempotency.key,
        bodyHash: input.idempotency.bodyHash,
        status: 200,
        response: toKeyRequestCard(updated) as unknown as Record<string, unknown>,
      });
    }

    return { ok: true, keyRequest: toKeyRequestRecord(updated), changed: true };
  });
}

export type DenyKeyRequestTxResult =
  | { readonly ok: true; readonly keyRequest: KeyRequestRecord; readonly changed: boolean }
  | {
      readonly ok: true;
      readonly idempotentResponse: Record<string, unknown>;
      readonly status: number;
      readonly changed: false;
    }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "conflict" | "expired" | "device_revoked" | "forbidden";
      readonly changed: boolean;
      readonly keyRequest?: KeyRequestRecord;
    };

/** Recusa explicitamente um pedido de chave pendente, emitindo `key-request.changed` e auditoria sem valor. */
export async function denyKeyRequestTx(
  client: SqlClient,
  input: {
    workspaceId: string;
    keyRequestId: string;
    memberId: string;
    deviceId: string;
    version: number;
    idempotency?: IdempotencyInput;
    now?: Date;
    recordAudit?: AuditRecorder;
  },
): Promise<DenyKeyRequestTxResult> {
  const at = input.now ?? new Date();
  const writeAudit = input.recordAudit ?? appendAudit;

  return client.transaction(async (tx) => {
    if (input.idempotency !== undefined) {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [input.deviceId + input.idempotency.key]);
      const prior = await lookupIdempotency(tx, {
        workspaceId: input.workspaceId,
        actorKey: input.deviceId,
        operation: input.idempotency.operation,
        key: input.idempotency.key,
        bodyHash: input.idempotency.bodyHash,
      });
      if (prior.kind === "conflict") return { ok: false, reason: "conflict", changed: false };
      if (prior.kind === "hit") {
        return { ok: true, idempotentResponse: prior.response, status: prior.status, changed: false };
      }
    }

    const [dev] = await tx.query<{ id: string; revoked_at: Date | string | null; role: string }>(
      `SELECT d.id, d.revoked_at, m.role
         FROM device d
         JOIN member m ON m.workspace_id = d.workspace_id AND m.id = d.member_id
        WHERE d.workspace_id = $1 AND d.id = $2 AND d.member_id = $3
        FOR SHARE`,
      [input.workspaceId, input.deviceId, input.memberId],
    );
    if (dev === undefined || dev.revoked_at !== null) {
      return { ok: false, reason: "device_revoked", changed: false };
    }
    if (dev.role !== "owner") {
      return { ok: false, reason: "forbidden", changed: false };
    }

    const [row] = await tx.query<KeyRequestRow>(
      `SELECT ${KEY_REQUEST_COLUMNS}
         FROM key_request
        WHERE workspace_id = $1 AND id = $2
        FOR UPDATE`,
      [input.workspaceId, input.keyRequestId],
    );
    if (row === undefined) {
      return { ok: false, reason: "not_found", changed: false };
    }

    const rowVersion = Number(row.version);

    if (row.state === "pending" && toDate(row.expires_at).getTime() <= at.getTime()) {
      const [expired] = await tx.query<KeyRequestRow>(
        `UPDATE key_request
            SET state = 'expired',
                version = version + 1,
                resolved_at = $3::timestamptz
          WHERE workspace_id = $1 AND id = $2 AND state = 'pending'
          RETURNING ${KEY_REQUEST_COLUMNS}`,
        [input.workspaceId, input.keyRequestId, at.toISOString()],
      );
      if (expired === undefined) throw new Error("key_request_expire");
      await appendEvent(tx, input.workspaceId, "key-request.changed", {
        id: expired.id.toLowerCase(),
        runId: expired.run_id.toLowerCase(),
        state: "expired",
      });
      await writeAudit(tx, {
        workspaceId: input.workspaceId,
        actor: { type: "system", id: "key-request-service" },
        botId: expired.bot_id.toLowerCase(),
        action: "key_request.expired",
        target: `key_request:${expired.id.toLowerCase()}`,
        purpose: expired.purpose,
        result: "denied",
        createdAt: at,
      });
      return { ok: false, reason: "expired", changed: true, keyRequest: toKeyRequestRecord(expired) };
    }

    if (row.state === "expired") {
      return { ok: false, reason: "expired", changed: false, keyRequest: toKeyRequestRecord(row) };
    }

    if (row.state === "denied") {
      if (input.version === rowVersion || input.version === rowVersion - 1) {
        const record = toKeyRequestRecord(row);
        if (input.idempotency !== undefined) {
          await saveIdempotency(tx, {
            workspaceId: input.workspaceId,
            actorKey: input.deviceId,
            operation: input.idempotency.operation,
            key: input.idempotency.key,
            bodyHash: input.idempotency.bodyHash,
            status: 200,
            response: toKeyRequestCard(row) as unknown as Record<string, unknown>,
          });
        }
        return { ok: true, keyRequest: record, changed: false };
      }
      return { ok: false, reason: "conflict", changed: false, keyRequest: toKeyRequestRecord(row) };
    }

    if (row.state !== "pending" || rowVersion !== input.version) {
      return { ok: false, reason: "conflict", changed: false, keyRequest: toKeyRequestRecord(row) };
    }

    const [updated] = await tx.query<KeyRequestRow>(
      `UPDATE key_request
          SET state = 'denied',
              version = version + 1,
              resolved_at = $3::timestamptz,
              resolved_by_member_id = $4,
              resolved_by_device_id = $5
        WHERE workspace_id = $1 AND id = $2 AND state = 'pending' AND version = $6
        RETURNING ${KEY_REQUEST_COLUMNS}`,
      [input.workspaceId, input.keyRequestId, at.toISOString(), input.memberId, input.deviceId, input.version],
    );
    if (updated === undefined) {
      return { ok: false, reason: "conflict", changed: false };
    }

    await appendEvent(tx, input.workspaceId, "key-request.changed", {
      id: updated.id.toLowerCase(),
      runId: updated.run_id.toLowerCase(),
      state: "denied",
    });

    await writeAudit(tx, {
      workspaceId: input.workspaceId,
      actor: { type: "device", id: input.deviceId },
      botId: updated.bot_id.toLowerCase(),
      action: "key_request.denied",
      target: `key_request:${updated.id.toLowerCase()}`,
      purpose: updated.purpose,
      result: "denied",
      createdAt: at,
    });

    if (input.idempotency !== undefined) {
      await saveIdempotency(tx, {
        workspaceId: input.workspaceId,
        actorKey: input.deviceId,
        operation: input.idempotency.operation,
        key: input.idempotency.key,
        bodyHash: input.idempotency.bodyHash,
        status: 200,
        response: toKeyRequestCard(updated) as unknown as Record<string, unknown>,
      });
    }

    return { ok: true, keyRequest: toKeyRequestRecord(updated), changed: true };
  });
}
