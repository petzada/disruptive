/**
 * Trilha de auditoria encadeada por workspace (spec M2-07, issue #173; base de M2-12).
 *
 * Regras invariantes:
 * - Cada registro de um workspace recebe `seq` contíguo (1, 2, 3...) sob trava transacional
 *   (`pg_advisory_xact_lock`) por workspace, serializando anexos concorrentes sem bloquear outros workspaces.
 * - O campo `hash` é o SHA-256 (hex minúsculo) da serialização canônica determinística (`auditCanonicalJson`)
 *   dos campos canônicos do registro mais `previousHash` (ou `GENESIS_HASH` no primeiro registro).
 * - Nunca guarda argumentos, parâmetros, texto de mensagem, segredos ou valores de ferramenta: apenas ator,
 *   ação, alvo, finalidade, resultado e horário, todos validados por formato estruturado.
 * - Ação sensível só acontece se a auditoria for gravada na mesma transação (`appendAudit(tx, ...)`):
 *   qualquer falha na auditoria lança erro e desfaz a transação inteira.
 */
import { createHash } from "node:crypto";
import type { SqlExecutor } from "../db/client.ts";

/** Classe do advisory lock da cadeia de auditoria (`pg_advisory_xact_lock(class, hashtext(workspace_id))`). */
export const AUDIT_CHAIN_LOCK_CLASS = 0x6473_7232;

/** `previousHash` do primeiro registro (`seq = 1`) de um workspace. */
export const GENESIS_HASH = "0".repeat(64);

/** Versão do formato canônico usado no cálculo de SHA-256. */
export const AUDIT_CANONICAL_VERSION = 1;

const VERIFY_BATCH = 2000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTOR_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ACTION_RE = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/;
const TARGET_RE = /^[a-z][a-z0-9_-]{0,31}(:[A-Za-z0-9._-]{1,120})?$/;
const PURPOSE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

export type AuditActorType = "owner" | "device" | "bot" | "system";
export type AuditResult = "allowed" | "denied" | "succeeded" | "failed" | "blocked";
export type AuditChainBreakReason = "missing_seq" | "previous_hash" | "hash";

const ACTOR_TYPES = new Set<AuditActorType>(["owner", "device", "bot", "system"]);
const RESULTS = new Set<AuditResult>(["allowed", "denied", "succeeded", "failed", "blocked"]);

export class AuditValidationError extends Error {
  override name = "AuditValidationError";
}

export interface AuditActor {
  type: AuditActorType;
  id: string;
}

export interface AuditAppendInput {
  workspaceId: string;
  actor: AuditActor;
  botId?: string | null;
  action: string;
  target: string;
  purpose: string;
  result: AuditResult;
  /** Opcional (padrão: `new Date()`). Truncado para precisão de milissegundos para determinismo. */
  createdAt?: Date;
}

export interface AuditChainedFields {
  id: string;
  workspaceId: string;
  seq: number;
  actorType: AuditActorType;
  actorId: string;
  botId: string | null;
  action: string;
  target: string;
  purpose: string;
  result: AuditResult;
  createdAt: Date;
}

export interface AuditRecord {
  id: string;
  workspaceId: string;
  seq: number;
  actorType: AuditActorType;
  actorId: string;
  botId: string | null;
  action: string;
  target: string;
  purpose: string;
  result: AuditResult;
  previousHash: string;
  hash: string;
  createdAt: string;
}

export interface AuditChainVerification {
  ok: boolean;
  checked: number;
  verifiedThrough: number;
  headSeq: number;
  headHash: string | null;
  firstInvalidSeq?: number;
  firstBreak?: { seq: number; reason: AuditChainBreakReason };
}

interface AuditLogRow extends Record<string, unknown> {
  id: string;
  workspace_id: string;
  seq: string | number;
  actor_type: AuditActorType;
  actor_id: string;
  bot_id: string | null;
  action: string;
  target: string;
  purpose: string;
  result: AuditResult;
  previous_hash: string;
  hash: string;
  created_at: Date | string;
}

/** Normaliza UUIDs para minúsculas, igual ao formato devolvido pela coluna `uuid` do Postgres. */
export function uuidCase(id: string): string {
  return id.toLowerCase();
}

/**
 * Serialização JSON canônica determinística: chaves de objeto ordenadas lexicograficamente em todos os níveis,
 * `undefined` omitido em objetos (e `null` em arrays), `Date` em ISO 8601 UTC e números não finitos como `null`.
 */
export function auditCanonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : auditCanonicalJson(v))).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && typeof v !== "function")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${auditCanonicalJson(v)}`).join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) return "null";
  return JSON.stringify(value);
}

/**
 * Calcula o SHA-256 (hex minúsculo) sobre o registro canônico (versão 1) mais `previousHash`.
 * Campos cobertos: `v`, `id`, `workspaceId`, `seq`, `actorType`, `actorId`, `botId`, `action`, `target`,
 * `purpose`, `result`, `createdAt` (ISO 8601 UTC com precisão de milissegundos) e `previousHash`.
 */
export function auditRowHash(row: AuditChainedFields, previousHash: string): string {
  const canonical = auditCanonicalJson({
    v: AUDIT_CANONICAL_VERSION,
    id: uuidCase(row.id),
    workspaceId: uuidCase(row.workspaceId),
    seq: row.seq,
    actorType: row.actorType,
    actorId: row.actorId,
    botId: row.botId ? uuidCase(row.botId) : null,
    action: row.action,
    target: row.target,
    purpose: row.purpose,
    result: row.result,
    createdAt: row.createdAt.toISOString(),
    previousHash: previousHash.toLowerCase(),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function normalizeUuid(value: string, field: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new AuditValidationError(`campo ${field} inválido`);
  }
  return uuidCase(value);
}

function normalizeTimestamp(value: Date | undefined): Date {
  const raw = value ?? new Date();
  if (!(raw instanceof Date) || Number.isNaN(raw.getTime())) {
    throw new AuditValidationError("campo createdAt inválido");
  }
  return new Date(Math.trunc(raw.getTime()));
}

function validateInput(input: AuditAppendInput): {
  workspaceId: string;
  actorType: AuditActorType;
  actorId: string;
  botId: string | null;
  action: string;
  target: string;
  purpose: string;
  result: AuditResult;
  createdAt: Date;
} {
  const workspaceId = normalizeUuid(input.workspaceId, "workspaceId");
  const botId = input.botId == null ? null : normalizeUuid(input.botId, "botId");

  if (!input.actor || !ACTOR_TYPES.has(input.actor.type)) {
    throw new AuditValidationError("campo actor.type inválido");
  }
  if (typeof input.actor.id !== "string" || !ACTOR_ID_RE.test(input.actor.id)) {
    throw new AuditValidationError("campo actor.id inválido");
  }
  const actorId = UUID_RE.test(input.actor.id) ? uuidCase(input.actor.id) : input.actor.id;

  if (typeof input.action !== "string" || input.action.length > 64 || !ACTION_RE.test(input.action)) {
    throw new AuditValidationError("campo action inválido");
  }
  if (typeof input.target !== "string" || !TARGET_RE.test(input.target)) {
    throw new AuditValidationError("campo target inválido");
  }
  if (typeof input.purpose !== "string" || !PURPOSE_RE.test(input.purpose)) {
    throw new AuditValidationError("campo purpose inválido");
  }
  if (!RESULTS.has(input.result)) {
    throw new AuditValidationError("campo result inválido");
  }

  return {
    workspaceId,
    actorType: input.actor.type,
    actorId,
    botId,
    action: input.action,
    target: input.target,
    purpose: input.purpose,
    result: input.result,
    createdAt: normalizeTimestamp(input.createdAt),
  };
}

function rowToDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toAuditRecord(row: AuditLogRow): AuditRecord {
  return {
    id: uuidCase(row.id),
    workspaceId: uuidCase(row.workspace_id),
    seq: Number(row.seq),
    actorType: row.actor_type,
    actorId: row.actor_id,
    botId: row.bot_id ? uuidCase(row.bot_id) : null,
    action: row.action,
    target: row.target,
    purpose: row.purpose,
    result: row.result,
    previousHash: row.previous_hash,
    hash: row.hash,
    createdAt: rowToDate(row.created_at).toISOString(),
  };
}

/** Adquire a trava transacional da cadeia de auditoria do workspace até o fim da transação. */
export async function lockAuditChain(tx: SqlExecutor, workspaceId: string): Promise<void> {
  const normalized = normalizeUuid(workspaceId, "workspaceId");
  await tx.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))", [AUDIT_CHAIN_LOCK_CLASS, normalized]);
}

/** Lê a cabeça atual (`seq` e `hash`) da cadeia do workspace. */
export async function auditChainHead(
  sql: SqlExecutor,
  workspaceId: string,
): Promise<{ seq: number; hash: string } | null> {
  const normalized = normalizeUuid(workspaceId, "workspaceId");
  const [head] = await sql.query<{ seq: string | number; hash: string }>(
    "SELECT seq, hash FROM audit_log WHERE workspace_id = $1 ORDER BY seq DESC LIMIT 1",
    [normalized],
  );
  if (head === undefined) return null;
  return { seq: Number(head.seq), hash: head.hash };
}

/**
 * Anexa um registro encadeado à trilha de auditoria dentro da transação `tx` do efeito.
 *
 * Regra: ações sensíveis devem chamar `appendAudit(tx, ...)` na mesma transação do efeito;
 * qualquer erro aqui aborta a transação inteira e impede a ação.
 */
export async function appendAudit(tx: SqlExecutor, input: AuditAppendInput): Promise<AuditRecord> {
  const clean = validateInput(input);
  await lockAuditChain(tx, clean.workspaceId);
  const head = await auditChainHead(tx, clean.workspaceId);
  const seq = (head?.seq ?? 0) + 1;
  const previousHash = head?.hash ?? GENESIS_HASH;
  const id = crypto.randomUUID().toLowerCase();

  const hash = auditRowHash(
    {
      id,
      workspaceId: clean.workspaceId,
      seq,
      actorType: clean.actorType,
      actorId: clean.actorId,
      botId: clean.botId,
      action: clean.action,
      target: clean.target,
      purpose: clean.purpose,
      result: clean.result,
      createdAt: clean.createdAt,
    },
    previousHash,
  );

  const [inserted] = await tx.query<AuditLogRow>(
    `INSERT INTO audit_log
       (id, workspace_id, seq, actor_type, actor_id, bot_id, action, target, purpose, result, previous_hash, hash, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz)
     RETURNING id, workspace_id, seq, actor_type, actor_id, bot_id, action, target, purpose, result, previous_hash, hash, created_at`,
    [
      id,
      clean.workspaceId,
      seq,
      clean.actorType,
      clean.actorId,
      clean.botId,
      clean.action,
      clean.target,
      clean.purpose,
      clean.result,
      previousHash,
      hash,
      clean.createdAt.toISOString(),
    ],
  );
  if (inserted === undefined) throw new Error("audit_insert");
  return toAuditRecord(inserted);
}

/**
 * Percorre a cadeia de auditoria de um workspace e aponta o primeiro registro inválido
 * (lacuna de sequência, `previous_hash` divergente ou `hash` recalculado divergente).
 */
export async function verifyAuditChain(
  sql: SqlExecutor,
  workspaceId: string,
  range: { fromSeq?: number; toSeq?: number } = {},
): Promise<AuditChainVerification> {
  const normalized = normalizeUuid(workspaceId, "workspaceId");
  const head = await auditChainHead(sql, normalized);
  const headSeq = head?.seq ?? 0;
  const headHash = head?.hash ?? null;

  if (headSeq === 0) {
    return { ok: true, checked: 0, verifiedThrough: 0, headSeq: 0, headHash: null };
  }

  const fromSeq = Math.max(1, range.fromSeq ?? 1);
  const toSeq = Math.min(range.toSeq ?? headSeq, headSeq);

  let prev = GENESIS_HASH;
  let verifiedThrough = fromSeq - 1;
  if (fromSeq > 1) {
    const [before] = await sql.query<{ hash: string }>(
      "SELECT hash FROM audit_log WHERE workspace_id = $1 AND seq = $2",
      [normalized, fromSeq - 1],
    );
    if (before === undefined) {
      return {
        ok: false,
        checked: 0,
        verifiedThrough: 0,
        headSeq,
        headHash,
        firstInvalidSeq: fromSeq - 1,
        firstBreak: { seq: fromSeq - 1, reason: "missing_seq" },
      };
    }
    prev = before.hash;
  }

  let expected = fromSeq;
  let checked = 0;
  let firstBreak: AuditChainVerification["firstBreak"];

  while (expected <= toSeq && firstBreak === undefined) {
    const rows = await sql.query<AuditLogRow>(
      `SELECT id, workspace_id, seq, actor_type, actor_id, bot_id, action, target, purpose, result, previous_hash, hash, created_at
         FROM audit_log
        WHERE workspace_id = $1 AND seq >= $2 AND seq <= $3
        ORDER BY seq ASC
        LIMIT $4`,
      [normalized, expected, toSeq, VERIFY_BATCH],
    );
    if (rows.length === 0) {
      firstBreak = { seq: expected, reason: "missing_seq" };
      break;
    }
    for (const row of rows) {
      const seq = Number(row.seq);
      if (seq !== expected) {
        firstBreak = { seq: expected, reason: "missing_seq" };
        break;
      }
      if (row.previous_hash !== prev) {
        firstBreak = { seq, reason: "previous_hash" };
        break;
      }
      const computed = auditRowHash(
        {
          id: row.id,
          workspaceId: row.workspace_id,
          seq,
          actorType: row.actor_type,
          actorId: row.actor_id,
          botId: row.bot_id,
          action: row.action,
          target: row.target,
          purpose: row.purpose,
          result: row.result,
          createdAt: rowToDate(row.created_at),
        },
        prev,
      );
      if (computed !== row.hash) {
        firstBreak = { seq, reason: "hash" };
        break;
      }
      prev = computed;
      verifiedThrough = seq;
      expected += 1;
      checked += 1;
    }
  }

  return {
    ok: firstBreak === undefined,
    checked,
    verifiedThrough,
    headSeq,
    headHash,
    ...(firstBreak !== undefined ? { firstInvalidSeq: firstBreak.seq, firstBreak } : {}),
  };
}
