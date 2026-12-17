/**
 * Persistência e transições transacionais de aprovações de ferramentas (spec M2-07; issue #175).
 *
 * Portado e adaptado de `agentes.chat` (`packages/engine/src/approvals.ts`), reduzido ao modelo de dono
 * único do disruptive:
 * - Nunca persiste argumentos em claro; guarda apenas o hash SHA-256 (`args_hash`).
 * - Decisão única do dono em transação com `SELECT ... FOR UPDATE` e controle de versão (`version`).
 * - Validade inicial de 15 min avaliada sempre com o relógio do servidor.
 * - Decisão repetida (mesma escolha) é idempotente; decisão concorrente divergente retorna conflito (409).
 * - Toda criação e desfecho é auditado na cadeia encadeada (`appendAudit`) na mesma transação: se a
 *   auditoria falhar, a transação inteira é revertida.
 * - Efeito externo incerto (`execution_state = 'uncertain'`) bloqueia repetição até reconciliação explícita.
 */
import { type AuditAppendInput, type AuditRecord, appendAudit } from "../audit/chain.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import { redact } from "../memory/embeddings.ts";
import type { ToolClass } from "../tools/catalog.ts";
import type { PendingToolCall } from "../tools/gateway.ts";
import type { ApprovalRequiredReason, CallOriginKind } from "../tools/policy.ts";

/** Validade inicial padrão de um pedido de aprovação (15 minutos). */
export const APPROVAL_TTL_MS = 15 * 60_000;

/** Tamanho máximo do motivo opcional informado pelo dono. */
export const APPROVAL_REASON_MAX = 1000;

export type ApprovalState = "pending" | "approved" | "denied" | "expired" | "cancelled";
export type ApprovalDecisionKind = "approve" | "deny";
export type ApprovalRisk = "low" | "medium" | "high";
export type ApprovalExecutionState = "none" | "running" | "succeeded" | "failed" | "uncertain" | "reconciled";
export type ReconciledOutcome = "succeeded" | "failed" | "cancelled";

/** Cartão retornado pelo contrato HTTP (`docs/contracts/bots-rpc.md`). */
export interface ApprovalCard {
  id: string;
  botId: string;
  projectId: string;
  runId: string;
  action: string;
  target: string;
  risk: ApprovalRisk;
  cost?: string;
  expiresAt: string;
  state: ApprovalState;
  version: number;
}

/** Registro completo interno (sem argumentos em claro — apenas `argsHash`). */
export interface ApprovalRecord extends ApprovalCard {
  workspaceId: string;
  conversationId: string;
  sessionId: string;
  callId: string;
  tool: string;
  toolClass: ToolClass;
  approvalReason: ApprovalRequiredReason;
  originKind: CallOriginKind;
  originUntrusted: boolean;
  argsHash: string;
  createdAt: string;
  decidedAt?: string;
  decidedByMemberId?: string;
  decidedByDeviceId?: string;
  decisionReason?: string;
  consumedAt?: string;
  executionState: ApprovalExecutionState;
  reconciledAt?: string;
  reconciledByMemberId?: string;
  reconciledByDeviceId?: string;
  reconciledOutcome?: ReconciledOutcome;
}

export class UnreconciledEffectError extends Error {
  override name = "UnreconciledEffectError";
  constructor(readonly approvalId: string) {
    super("efeito externo incerto aguarda reconciliação antes de repetir");
  }
}

interface ApprovalRow extends Record<string, unknown> {
  id: string;
  workspace_id: string;
  bot_id: string;
  project_id: string;
  conversation_id: string;
  run_id: string;
  session_id: string;
  call_id: string;
  tool: string;
  tool_class: ToolClass;
  action: string;
  target: string;
  risk: ApprovalRisk;
  cost: string | null;
  approval_reason: ApprovalRequiredReason;
  origin_kind: CallOriginKind;
  origin_untrusted: boolean;
  args_hash: string;
  state: ApprovalState;
  version: number;
  created_at: Date | string;
  expires_at: Date | string;
  decided_at: Date | string | null;
  decided_by_member_id: string | null;
  decided_by_device_id: string | null;
  decision_reason: string | null;
  consumed_at: Date | string | null;
  execution_state: ApprovalExecutionState;
  reconciled_at: Date | string | null;
  reconciled_by_member_id: string | null;
  reconciled_by_device_id: string | null;
  reconciled_outcome: ReconciledOutcome | null;
}

export const APPROVAL_COLUMNS = `
  id, workspace_id, bot_id, project_id, conversation_id, run_id, session_id, call_id,
  tool, tool_class, action, target, risk, cost, approval_reason, origin_kind, origin_untrusted,
  args_hash, state, version, created_at, expires_at, decided_at, decided_by_member_id,
  decided_by_device_id, decision_reason, consumed_at, execution_state,
  reconciled_at, reconciled_by_member_id, reconciled_by_device_id, reconciled_outcome
`;

function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export function toApprovalCard(row: ApprovalRow): ApprovalCard {
  const card: ApprovalCard = {
    id: row.id.toLowerCase(),
    botId: row.bot_id.toLowerCase(),
    projectId: row.project_id.toLowerCase(),
    runId: row.run_id.toLowerCase(),
    action: row.action,
    target: row.target,
    risk: row.risk,
    expiresAt: toIso(row.expires_at),
    state: row.state,
    version: Number(row.version),
  };
  if (row.cost !== null) card.cost = row.cost;
  return card;
}

export function toApprovalRecord(row: ApprovalRow): ApprovalRecord {
  const rec: ApprovalRecord = {
    ...toApprovalCard(row),
    workspaceId: row.workspace_id.toLowerCase(),
    conversationId: row.conversation_id.toLowerCase(),
    sessionId: row.session_id.toLowerCase(),
    callId: row.call_id,
    tool: row.tool,
    toolClass: row.tool_class,
    approvalReason: row.approval_reason,
    originKind: row.origin_kind,
    originUntrusted: Boolean(row.origin_untrusted),
    argsHash: row.args_hash,
    createdAt: toIso(row.created_at),
    executionState: row.execution_state,
  };
  if (row.decided_at !== null) rec.decidedAt = toIso(row.decided_at);
  if (row.decided_by_member_id !== null) rec.decidedByMemberId = row.decided_by_member_id.toLowerCase();
  if (row.decided_by_device_id !== null) rec.decidedByDeviceId = row.decided_by_device_id.toLowerCase();
  if (row.decision_reason !== null) rec.decisionReason = row.decision_reason;
  if (row.consumed_at !== null) rec.consumedAt = toIso(row.consumed_at);
  if (row.reconciled_at !== null) rec.reconciledAt = toIso(row.reconciled_at);
  if (row.reconciled_by_member_id !== null) rec.reconciledByMemberId = row.reconciled_by_member_id.toLowerCase();
  if (row.reconciled_by_device_id !== null) rec.reconciledByDeviceId = row.reconciled_by_device_id.toLowerCase();
  if (row.reconciled_outcome !== null) rec.reconciledOutcome = row.reconciled_outcome;
  return rec;
}

export function riskForToolClass(toolClass: ToolClass): ApprovalRisk {
  switch (toolClass) {
    case "spend":
    case "sensitive":
    case "merge":
    case "deploy":
      return "high";
    case "external_send":
    case "internet":
    case "scoped_write":
      return "medium";
    case "read":
      return "low";
  }
}

export function safeApprovalTarget(pending: Pick<PendingToolCall, "tool" | "target">): string {
  if (pending.target !== undefined) {
    const clean = redact(pending.target).replace(/\s+/g, " ").trim().slice(0, 256);
    if (clean.length > 0) return clean;
  }
  return `tool:${pending.tool}`;
}

export function safeApprovalCost(cost: string | undefined): string | null {
  if (cost === undefined) return null;
  const clean = redact(cost).replace(/\s+/g, " ").trim().slice(0, 64);
  return clean.length > 0 ? clean : null;
}

export function sanitizeDecisionReason(reason: string | undefined): string | null {
  if (reason === undefined) return null;
  const clean = redact(reason).trim().slice(0, APPROVAL_REASON_MAX);
  return clean.length > 0 ? clean : null;
}

export type AuditRecorder = (tx: SqlExecutor, input: AuditAppendInput) => Promise<AuditRecord>;

/**
 * Persiste um pedido de aprovação dentro da transação do gateway (`onPending`).
 * Recusa criar novo pedido se houver efeito externo incerto ainda não reconciliado para a mesma ação/hash.
 */
export async function insertPendingApproval(
  tx: SqlExecutor,
  pending: PendingToolCall,
  opts: {
    ttlMs?: number;
    now?: Date;
    recordAudit?: AuditRecorder;
  } = {},
): Promise<ApprovalRecord> {
  const ttlMs = opts.ttlMs ?? APPROVAL_TTL_MS;
  const createdAt = opts.now ?? new Date(pending.createdAt);
  const expiresAt = new Date(createdAt.getTime() + ttlMs);
  const writeAudit = opts.recordAudit ?? appendAudit;

  // Se existe efeito externo incerto aguardando reconciliação para o mesmo bot/projeto/ferramenta/argsHash,
  // recusa repetir até reconciliar.
  const [uncertain] = await tx.query<{ id: string }>(
    `SELECT id
       FROM tool_approval
      WHERE workspace_id = $1
        AND bot_id = $2
        AND project_id = $3
        AND tool = $4
        AND args_hash = $5
        AND execution_state = 'uncertain'
      LIMIT 1`,
    [pending.workspaceId, pending.botId, pending.projectId, pending.tool, pending.argsHash],
  );
  if (uncertain !== undefined) {
    throw new UnreconciledEffectError(uncertain.id.toLowerCase());
  }

  const [row] = await tx.query<ApprovalRow>(
    `INSERT INTO tool_approval
       (id, workspace_id, bot_id, project_id, conversation_id, run_id, session_id, call_id,
        tool, tool_class, action, target, risk, cost, approval_reason, origin_kind, origin_untrusted,
        args_hash, state, version, created_at, expires_at)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, $12, $13, $14, $15, $16, $17,
        $18, 'pending', 1, $19::timestamptz, $20::timestamptz)
     RETURNING ${APPROVAL_COLUMNS}`,
    [
      pending.id,
      pending.workspaceId,
      pending.botId,
      pending.projectId,
      pending.conversationId,
      pending.runId,
      pending.sessionId,
      pending.callId,
      pending.tool,
      pending.toolClass,
      pending.tool,
      safeApprovalTarget(pending),
      riskForToolClass(pending.toolClass),
      safeApprovalCost(pending.cost),
      pending.reason,
      pending.origin.kind,
      pending.origin.untrusted,
      pending.argsHash,
      createdAt.toISOString(),
      expiresAt.toISOString(),
    ],
  );
  if (row === undefined) throw new Error("approval_insert");

  await appendEvent(tx, pending.workspaceId, "approval.changed", {
    id: row.id.toLowerCase(),
    runId: row.run_id.toLowerCase(),
    state: "pending",
  });

  await writeAudit(tx, {
    workspaceId: pending.workspaceId,
    actor: { type: "bot", id: pending.botId },
    botId: pending.botId,
    action: "approval.requested",
    target: `approval:${row.id.toLowerCase()}`,
    purpose: pending.reason,
    result: "blocked",
    createdAt,
  });

  return toApprovalRecord(row);
}

export async function getApprovalRecord(
  sql: SqlExecutor,
  workspaceId: string,
  approvalId: string,
): Promise<ApprovalRecord | undefined> {
  const [row] = await sql.query<ApprovalRow>(
    `SELECT ${APPROVAL_COLUMNS}
       FROM tool_approval
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, approvalId],
  );
  return row ? toApprovalRecord(row) : undefined;
}

export async function getApprovalCard(
  sql: SqlExecutor,
  workspaceId: string,
  approvalId: string,
): Promise<ApprovalCard | undefined> {
  const [row] = await sql.query<ApprovalRow>(
    `SELECT ${APPROVAL_COLUMNS}
       FROM tool_approval
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, approvalId],
  );
  return row ? toApprovalCard(row) : undefined;
}

export interface ListApprovalsOptions {
  state?: ApprovalState;
  botId?: string;
  projectId?: string;
  runId?: string;
  after?: { createdAt: string; id: string };
  limit: number;
}

export async function listApprovals(
  sql: SqlExecutor,
  workspaceId: string,
  options: ListApprovalsOptions,
): Promise<{ items: ApprovalCard[]; hasMore: boolean; lastCreatedAt?: string }> {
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
  const rows = await sql.query<ApprovalRow>(
    `SELECT ${APPROVAL_COLUMNS}
       FROM tool_approval
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ASC, id ASC
      LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.length > options.limit;
  const page = hasMore ? rows.slice(0, options.limit) : rows;
  const lastRow = page.at(-1);
  return {
    items: page.map(toApprovalCard),
    hasMore,
    ...(lastRow !== undefined ? { lastCreatedAt: toIso(lastRow.created_at) } : {}),
  };
}

/**
 * Expira pedidos pendentes cujo `expires_at <= now` (relógio do servidor), emitindo evento `approval.changed`
 * e auditando cada expiração na mesma transação.
 */
export async function expireOverdueApprovals(
  client: SqlClient,
  opts: {
    workspaceId?: string;
    approvalId?: string;
    now?: Date;
    recordAudit?: AuditRecorder;
  } = {},
): Promise<ApprovalRecord[]> {
  const at = opts.now ?? new Date();
  const writeAudit = opts.recordAudit ?? appendAudit;
  return client.transaction(async (tx) => {
    const params: unknown[] = [at.toISOString()];
    const clauses = ["state = 'pending'", "expires_at <= $1::timestamptz"];
    if (opts.workspaceId !== undefined) {
      params.push(opts.workspaceId);
      clauses.push(`workspace_id = $${params.length}`);
    }
    if (opts.approvalId !== undefined) {
      params.push(opts.approvalId);
      clauses.push(`id = $${params.length}`);
    }

    const rows = await tx.query<ApprovalRow>(
      `SELECT ${APPROVAL_COLUMNS}
         FROM tool_approval
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at ASC, id ASC
        FOR UPDATE`,
      params,
    );

    const expired: ApprovalRecord[] = [];
    for (const row of rows) {
      const [updated] = await tx.query<ApprovalRow>(
        `UPDATE tool_approval
            SET state = 'expired',
                version = version + 1,
                decided_at = $3::timestamptz
          WHERE workspace_id = $1 AND id = $2 AND state = 'pending'
          RETURNING ${APPROVAL_COLUMNS}`,
        [row.workspace_id, row.id, at.toISOString()],
      );
      if (updated === undefined) continue;
      await appendEvent(tx, updated.workspace_id.toLowerCase(), "approval.changed", {
        id: updated.id.toLowerCase(),
        runId: updated.run_id.toLowerCase(),
        state: "expired",
      });
      await writeAudit(tx, {
        workspaceId: updated.workspace_id.toLowerCase(),
        actor: { type: "system", id: "approval-service" },
        botId: updated.bot_id.toLowerCase(),
        action: "approval.expired",
        target: `approval:${updated.id.toLowerCase()}`,
        purpose: "approval_expired",
        result: "denied",
        createdAt: at,
      });
      expired.push(toApprovalRecord(updated));
    }
    return expired;
  });
}

export type DecideApprovalTxResult =
  | { readonly ok: true; readonly approval: ApprovalRecord; readonly changed: boolean }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "conflict" | "expired" | "device_revoked";
      readonly changed: boolean;
      readonly approval?: ApprovalRecord;
    };

/**
 * Registra a decisão única do dono em transação com `SELECT ... FOR UPDATE`:
 * - Confere dispositivo ativo (não revogado) dentro da transação.
 * - Avalia expiração com o relógio do servidor (`expires_at <= now`): transita para `expired` e retorna `expired`.
 * - Mesma decisão repetida (clique duplo / retry com versão atual ou imediatamente anterior) é idempotente.
 * - Decisão concorrente divergente ou versão incompatível retorna `conflict` (409).
 * - Grava evento `approval.changed` e auditoria encadeada na mesma transação.
 */
export async function decideApprovalTx(
  client: SqlClient,
  input: {
    workspaceId: string;
    approvalId: string;
    memberId: string;
    /**
     * Dispositivo pareado que decidiu. `null`: decisão do dono pela conversa comigo mesmo do WhatsApp (`aprovar
     * <código>`, spec M4-03 §Regras 7; #291), já confirmada no gateway: exige o membro dono, sem dispositivo.
     */
    deviceId: string | null;
    version: number;
    decision: ApprovalDecisionKind;
    reason?: string;
    now?: Date;
    recordAudit?: AuditRecorder;
  },
): Promise<DecideApprovalTxResult> {
  const at = input.now ?? new Date();
  const writeAudit = input.recordAudit ?? appendAudit;

  return client.transaction(async (tx) => {
    if (input.deviceId === null) {
      const [owner] = await tx.query(
        "SELECT 1 FROM member WHERE workspace_id = $1 AND id = $2 AND role = 'owner' FOR SHARE",
        [input.workspaceId, input.memberId],
      );
      if (owner === undefined) return { ok: false, reason: "device_revoked", changed: false };
    } else {
      const [dev] = await tx.query<{ id: string; revoked_at: Date | string | null }>(
        `SELECT id, revoked_at
           FROM device
          WHERE workspace_id = $1 AND id = $2 AND member_id = $3
          FOR SHARE`,
        [input.workspaceId, input.deviceId, input.memberId],
      );
      if (dev === undefined || dev.revoked_at !== null) {
        return { ok: false, reason: "device_revoked", changed: false };
      }
    }

    const [row] = await tx.query<ApprovalRow>(
      `SELECT ${APPROVAL_COLUMNS}
         FROM tool_approval
        WHERE workspace_id = $1 AND id = $2
        FOR UPDATE`,
      [input.workspaceId, input.approvalId],
    );
    if (row === undefined) {
      return { ok: false, reason: "not_found", changed: false };
    }

    const rowVersion = Number(row.version);
    const expectedState: ApprovalState = input.decision === "approve" ? "approved" : "denied";

    // Expiração avaliada no servidor antes de aceitar decisão em pedido pendente.
    if (row.state === "pending" && toDate(row.expires_at).getTime() <= at.getTime()) {
      const [expired] = await tx.query<ApprovalRow>(
        `UPDATE tool_approval
            SET state = 'expired',
                version = version + 1,
                decided_at = $3::timestamptz
          WHERE workspace_id = $1 AND id = $2 AND state = 'pending'
          RETURNING ${APPROVAL_COLUMNS}`,
        [input.workspaceId, input.approvalId, at.toISOString()],
      );
      if (expired === undefined) throw new Error("approval_expire");
      await appendEvent(tx, input.workspaceId, "approval.changed", {
        id: expired.id.toLowerCase(),
        runId: expired.run_id.toLowerCase(),
        state: "expired",
      });
      await writeAudit(tx, {
        workspaceId: input.workspaceId,
        actor: { type: "system", id: "approval-service" },
        botId: expired.bot_id.toLowerCase(),
        action: "approval.expired",
        target: `approval:${expired.id.toLowerCase()}`,
        purpose: "approval_expired",
        result: "denied",
        createdAt: at,
      });
      return { ok: false, reason: "expired", changed: true, approval: toApprovalRecord(expired) };
    }

    if (row.state === "expired") {
      return { ok: false, reason: "expired", changed: false, approval: toApprovalRecord(row) };
    }

    if (row.state === "cancelled") {
      return { ok: false, reason: "conflict", changed: false, approval: toApprovalRecord(row) };
    }

    // Já decidido: idempotente se for a mesma decisão (inclusive clique duplo com a versão anterior);
    // divergente retorna 409 conflict.
    if (row.state === "approved" || row.state === "denied") {
      if (row.state === expectedState && (input.version === rowVersion || input.version === rowVersion - 1)) {
        return { ok: true, approval: toApprovalRecord(row), changed: false };
      }
      return { ok: false, reason: "conflict", changed: false, approval: toApprovalRecord(row) };
    }

    // Estado atual: pending
    if (rowVersion !== input.version) {
      return { ok: false, reason: "conflict", changed: false, approval: toApprovalRecord(row) };
    }

    const cleanReason = sanitizeDecisionReason(input.reason);
    const [updated] = await tx.query<ApprovalRow>(
      `UPDATE tool_approval
          SET state = $3,
              version = version + 1,
              decided_at = $4::timestamptz,
              decided_by_member_id = $5,
              decided_by_device_id = $6,
              decision_reason = $7
        WHERE workspace_id = $1 AND id = $2 AND state = 'pending' AND version = $8
        RETURNING ${APPROVAL_COLUMNS}`,
      [
        input.workspaceId,
        input.approvalId,
        expectedState,
        at.toISOString(),
        input.memberId,
        input.deviceId,
        cleanReason,
        input.version,
      ],
    );
    if (updated === undefined) {
      return { ok: false, reason: "conflict", changed: false };
    }

    await appendEvent(tx, input.workspaceId, "approval.changed", {
      id: updated.id.toLowerCase(),
      runId: updated.run_id.toLowerCase(),
      state: expectedState,
    });

    await writeAudit(tx, {
      workspaceId: input.workspaceId,
      actor: input.deviceId === null ? { type: "owner", id: input.memberId } : { type: "device", id: input.deviceId },
      botId: updated.bot_id.toLowerCase(),
      action: expectedState === "approved" ? "approval.approved" : "approval.denied",
      target: `approval:${updated.id.toLowerCase()}`,
      purpose: input.deviceId === null ? "owner_decision.whatsapp" : "owner_decision",
      result: expectedState === "approved" ? "allowed" : "denied",
      createdAt: at,
    });

    return { ok: true, approval: toApprovalRecord(updated), changed: true };
  });
}

export type ReconcileApprovalResult =
  | { readonly ok: true; readonly approval: ApprovalRecord; readonly changed: boolean }
  | { readonly ok: false; readonly reason: "not_found" | "not_uncertain" | "device_revoked" };

/**
 * Reconcilia um pedido marcado com efeito externo incerto (`execution_state = 'uncertain'`),
 * liberando futuras tentativas explícitas sem re-executar este pedido já consumido.
 */
export async function reconcileApprovalTx(
  client: SqlClient,
  input: {
    workspaceId: string;
    approvalId: string;
    memberId: string;
    deviceId: string;
    outcome: ReconciledOutcome;
    now?: Date;
    recordAudit?: AuditRecorder;
  },
): Promise<ReconcileApprovalResult> {
  const at = input.now ?? new Date();
  const writeAudit = input.recordAudit ?? appendAudit;

  return client.transaction(async (tx) => {
    const [dev] = await tx.query<{ id: string; revoked_at: Date | string | null }>(
      `SELECT id, revoked_at
         FROM device
        WHERE workspace_id = $1 AND id = $2 AND member_id = $3
        FOR SHARE`,
      [input.workspaceId, input.deviceId, input.memberId],
    );
    if (dev === undefined || dev.revoked_at !== null) {
      return { ok: false, reason: "device_revoked" };
    }

    const [row] = await tx.query<ApprovalRow>(
      `SELECT ${APPROVAL_COLUMNS}
         FROM tool_approval
        WHERE workspace_id = $1 AND id = $2
        FOR UPDATE`,
      [input.workspaceId, input.approvalId],
    );
    if (row === undefined) return { ok: false, reason: "not_found" };

    if (row.execution_state === "reconciled" && row.reconciled_outcome === input.outcome) {
      return { ok: true, approval: toApprovalRecord(row), changed: false };
    }
    if (row.execution_state !== "uncertain") {
      return { ok: false, reason: "not_uncertain" };
    }

    const [updated] = await tx.query<ApprovalRow>(
      `UPDATE tool_approval
          SET execution_state = 'reconciled',
              version = version + 1,
              reconciled_at = $3::timestamptz,
              reconciled_by_member_id = $4,
              reconciled_by_device_id = $5,
              reconciled_outcome = $6
        WHERE workspace_id = $1 AND id = $2 AND execution_state = 'uncertain'
        RETURNING ${APPROVAL_COLUMNS}`,
      [input.workspaceId, input.approvalId, at.toISOString(), input.memberId, input.deviceId, input.outcome],
    );
    if (updated === undefined) return { ok: false, reason: "not_uncertain" };

    await appendEvent(tx, input.workspaceId, "approval.changed", {
      id: updated.id.toLowerCase(),
      runId: updated.run_id.toLowerCase(),
      state: updated.state,
    });

    await writeAudit(tx, {
      workspaceId: input.workspaceId,
      actor: { type: "device", id: input.deviceId },
      botId: updated.bot_id.toLowerCase(),
      action: "approval.reconciled",
      target: `approval:${updated.id.toLowerCase()}`,
      purpose: "owner_reconciliation",
      result: input.outcome === "succeeded" ? "succeeded" : "failed",
      createdAt: at,
    });

    return { ok: true, approval: toApprovalRecord(updated), changed: true };
  });
}

/**
 * Recuperação na subida do servidor após reinício:
 * 1. Expira pedidos `pending` vencidos.
 * 2. Marca pedidos `approved` com `execution_state = 'running'` (queda no meio do efeito) como `'uncertain'`,
 *    exigindo reconciliação antes de repetir.
 */
export async function recoverApprovalsTx(
  client: SqlClient,
  opts: { now?: Date; recordAudit?: AuditRecorder } = {},
): Promise<{ expired: ApprovalRecord[]; uncertain: ApprovalRecord[] }> {
  const at = opts.now ?? new Date();
  const writeAudit = opts.recordAudit ?? appendAudit;
  const expired = await expireOverdueApprovals(client, { now: at, recordAudit: writeAudit });

  const uncertain = await client.transaction(async (tx) => {
    const rows = await tx.query<ApprovalRow>(
      `SELECT ${APPROVAL_COLUMNS}
         FROM tool_approval
        WHERE state = 'approved' AND execution_state = 'running'
        ORDER BY created_at ASC, id ASC
        FOR UPDATE`,
    );
    const marked: ApprovalRecord[] = [];
    for (const row of rows) {
      const [updated] = await tx.query<ApprovalRow>(
        `UPDATE tool_approval
            SET execution_state = 'uncertain',
                version = version + 1
          WHERE workspace_id = $1 AND id = $2 AND execution_state = 'running'
          RETURNING ${APPROVAL_COLUMNS}`,
        [row.workspace_id, row.id],
      );
      if (updated === undefined) continue;
      await appendEvent(tx, updated.workspace_id.toLowerCase(), "approval.changed", {
        id: updated.id.toLowerCase(),
        runId: updated.run_id.toLowerCase(),
        state: updated.state,
      });
      await writeAudit(tx, {
        workspaceId: updated.workspace_id.toLowerCase(),
        actor: { type: "system", id: "approval-service" },
        botId: updated.bot_id.toLowerCase(),
        action: "approval.uncertain",
        target: `approval:${updated.id.toLowerCase()}`,
        purpose: "reconciliation_required",
        result: "failed",
        createdAt: at,
      });
      marked.push(toApprovalRecord(updated));
    }
    return marked;
  });

  return { expired, uncertain };
}
