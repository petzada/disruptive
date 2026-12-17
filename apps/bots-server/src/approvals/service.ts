/**
 * Serviço de ciclo de vida de aprovações (spec M2-07; issue #175):
 * - Persiste pedidos retidos pelo gateway (`approvalHook.onPending`) guardando apenas `argsHash`.
 * - Aplica decisão única do dono (`decide`) com lock transacional, idempotência e controle de versão.
 * - Ao negar: envia `tool.result` `denied` ao bot e alimenta `learning.ts` sem dados sensíveis.
 * - Ao aprovar: revalida escopo, política, dispositivo, validade e `argsHash` antes do efeito,
 *   retomando exatamente uma vez (`consumed_at` no Postgres, seguro após reinício).
 * - Se o efeito externo falhar depois de iniciado: marca `execution_state = 'uncertain'` e recusa
 *   repetir até reconciliação explícita (`reconcile`).
 */
import { appendAudit } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { appendEvent } from "../events/log.ts";
import type { MachineChannel, ToolDecider, ToolDeciderResult, ToolResultFlags } from "../machine/channel.ts";
import type { ToolOutcome } from "../machine/contracts.ts";
import type { MachineLogger } from "../machine/supervisor.ts";
import { recordMessageFeedback } from "../memory/learning.ts";
import type { PushService } from "../push/service.ts";
import { isPlainJsonObject, type ToolCatalogEntry } from "../tools/catalog.ts";
import {
  type ApprovalDecisionHook,
  type GatewayDenyReason,
  hashToolArgs,
  type ToolExecutor,
  type ToolGateway,
  type VerifiedRunScope,
} from "../tools/gateway.ts";
import {
  APPROVAL_COLUMNS,
  APPROVAL_TTL_MS,
  type ApprovalCard,
  type ApprovalDecisionKind,
  type ApprovalRecord,
  type AuditRecorder,
  decideApprovalTx,
  expireOverdueApprovals,
  getApprovalCard,
  getApprovalRecord,
  insertPendingApproval,
  type ListApprovalsOptions,
  listApprovals,
  type ReconciledOutcome,
  reconcileApprovalTx,
  recoverApprovalsTx,
  toApprovalCard,
  toApprovalRecord,
} from "./store.ts";

/** Intervalo padrão da varredura periódica de aprovações vencidas (30 segundos). */
export const DEFAULT_EXPIRY_SWEEP_MS = 30_000;

export interface ApprovalServiceOptions {
  readonly sql: SqlClient;
  readonly hub: RealtimeHub;
  readonly channel?: MachineChannel;
  readonly executeTool?: ToolExecutor;
  readonly ttlMs?: number;
  readonly autoConsume?: boolean;
  readonly now?: () => Date;
  readonly recordAudit?: AuditRecorder;
  readonly log?: MachineLogger;
  readonly push?: Pick<PushService, "notifyEvent">;
}

export type DecideResult =
  | {
      readonly ok: true;
      readonly card: ApprovalCard;
      readonly approval: ApprovalRecord;
      readonly changed: boolean;
      readonly consumption?: ConsumeResult;
      readonly feedbackId?: string;
      readonly proposalId?: string;
    }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "conflict" | "expired" | "device_revoked" | "audit_failed";
    };

export type ConsumeDenyReason =
  | "not_found"
  | "not_approved"
  | "expired"
  | "already_consumed"
  | "reconciliation_required"
  | "device_revoked"
  | "missing_args"
  | "args_hash_mismatch"
  | "audit_failed"
  | "uncertain_effect"
  | GatewayDenyReason;

export type ConsumeResult =
  | {
      readonly ok: true;
      readonly outcome: "allowed";
      readonly result?: unknown;
      readonly approval: ApprovalRecord;
    }
  | {
      readonly ok: false;
      readonly outcome: "denied" | "expired" | "failed";
      readonly reason: ConsumeDenyReason;
      readonly reconciliationRequired?: boolean;
      readonly approval?: ApprovalRecord;
    };

interface RawApprovalRow extends Record<string, unknown> {
  id: string;
  workspace_id: string;
  bot_id: string;
  project_id: string;
  conversation_id: string;
  run_id: string;
  session_id: string;
  call_id: string;
  tool: string;
  tool_class: ApprovalRecord["toolClass"];
  action: string;
  target: string;
  risk: ApprovalRecord["risk"];
  cost: string | null;
  approval_reason: ApprovalRecord["approvalReason"];
  origin_kind: ApprovalRecord["originKind"];
  origin_untrusted: boolean;
  args_hash: string;
  state: ApprovalRecord["state"];
  version: number;
  created_at: Date | string;
  expires_at: Date | string;
  decided_at: Date | string | null;
  decided_by_member_id: string | null;
  decided_by_device_id: string | null;
  decision_reason: string | null;
  consumed_at: Date | string | null;
  execution_state: ApprovalRecord["executionState"];
  reconciled_at: Date | string | null;
  reconciled_by_member_id: string | null;
  reconciled_by_device_id: string | null;
  reconciled_outcome: ApprovalRecord["reconciledOutcome"] | null;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function safeRefusalFeedbackText(tool: string, reason: string | undefined): string {
  if (reason && reason.trim().length > 0) {
    return `Ação ${tool} recusada pelo dono: ${reason.trim()}`;
  }
  return `Ação ${tool} recusada pelo dono.`;
}

export interface ApprovalService {
  /** Gancho passado ao `createToolGateway({ approvalHook })` para persistir pedidos pendentes. */
  readonly approvalHook: ApprovalDecisionHook;
  /** Liga o gateway ao serviço (necessário para revalidação antes do efeito e leitura de args em memória). */
  attachGateway(gateway: ToolGateway): void;
  /** Adaptador `ToolDecider` que delega ao gateway e notifica o hub após o commit de pedidos pendentes. */
  asToolDecider(): ToolDecider;
  /** Lista aprovações do workspace (expirando antes eventuais pendências vencidas no relógio do servidor). */
  list(
    workspaceId: string,
    options: ListApprovalsOptions,
  ): Promise<{ items: ApprovalCard[]; hasMore: boolean; lastCreatedAt?: string }>;
  /** Consulta um cartão de aprovação por id (expirando antes se vencido). */
  get(workspaceId: string, approvalId: string): Promise<ApprovalCard | undefined>;
  /** Consulta o registro interno completo (sem argumentos em claro). */
  getRecord(workspaceId: string, approvalId: string): Promise<ApprovalRecord | undefined>;
  /** Registra a decisão do dono, dispara efeitos pós-decisão (negação/feedback ou retomada única). */
  decide(input: {
    workspaceId: string;
    approvalId: string;
    memberId: string;
    /** `null`: decisão do dono pelo WhatsApp (`decideAsOwner`). */
    deviceId: string | null;
    version: number;
    decision: ApprovalDecisionKind;
    reason?: string;
  }): Promise<DecideResult>;
  /**
   * Decisão do dono pela conversa comigo mesmo do WhatsApp (#291): mesma rota de `decide` (versão lida agora,
   * idempotência, auditoria e retomada única), sem dispositivo. Quem chama já conferiu o código e a mensagem.
   */
  decideAsOwner(input: {
    workspaceId: string;
    approvalId: string;
    decision: ApprovalDecisionKind;
  }): Promise<DecideResult>;
  /**
   * Revalida e consome uma aprovação aprovada exatamente uma vez.
   * Pode ser chamado automaticamente após `decide` ou explicitamente após reinício/reconexão.
   */
  consume(
    workspaceId: string,
    approvalId: string,
    providedArgs?: Readonly<Record<string, unknown>>,
  ): Promise<ConsumeResult>;
  /** Reconcilia explicitamente um pedido com efeito externo incerto (`execution_state = 'uncertain'`). */
  reconcile(input: {
    workspaceId: string;
    approvalId: string;
    memberId: string;
    deviceId: string;
    outcome: ReconciledOutcome;
  }): Promise<
    | { readonly ok: true; readonly approval: ApprovalRecord; readonly changed: boolean }
    | { readonly ok: false; readonly reason: "not_found" | "not_uncertain" | "device_revoked" | "audit_failed" }
  >;
  /** Expira pendências vencidas no relógio do servidor, informando o canal de máquina e o hub. */
  expireOverdue(workspaceId?: string): Promise<ApprovalRecord[]>;
  /**
   * Inicia a varredura periódica de pendências vencidas em todos os workspaces.
   * Retorna a função de parada para o desligamento limpo do servidor.
   */
  startExpirySweep(intervalMs?: number): () => void;
  /** Rotina de recuperação após reinício do servidor (expira vencidas e marca `running` como `uncertain`). */
  recover(): Promise<{ expired: ApprovalRecord[]; uncertain: ApprovalRecord[] }>;
}

export function createApprovalService(opts: ApprovalServiceOptions): ApprovalService {
  const ttlMs = opts.ttlMs ?? APPROVAL_TTL_MS;
  const autoConsume = opts.autoConsume ?? true;
  const now = opts.now ?? (() => new Date());
  const writeAudit = opts.recordAudit ?? appendAudit;
  const log = opts.log ?? (() => {});

  let gateway: ToolGateway | undefined;

  function settleChannel(
    approval: Pick<ApprovalRecord, "botId" | "runId" | "sessionId" | "callId">,
    outcome: ToolOutcome,
    result?: unknown,
    flags: ToolResultFlags = {},
  ): void {
    gateway?.clearPending(approval.runId, approval.callId);
    if (opts.channel) {
      opts.channel.toolResult(
        approval.botId,
        approval.runId,
        approval.sessionId,
        approval.callId,
        outcome,
        result,
        flags,
      );
    }
  }

  async function recordRefusalLearning(
    approval: ApprovalRecord,
  ): Promise<{ feedbackId?: string; proposalId?: string }> {
    try {
      const [turn] = await opts.sql.query<{ message_id: string }>(
        "SELECT message_id FROM bot_turn WHERE workspace_id = $1 AND run_id = $2",
        [approval.workspaceId, approval.runId],
      );
      if (turn === undefined) return {};
      const res = await recordMessageFeedback(opts.sql, {
        workspaceId: approval.workspaceId,
        messageId: turn.message_id,
        kind: "refusal",
        text: safeRefusalFeedbackText(approval.tool, approval.decisionReason),
      });
      if (!res.ok) return {};
      if (res.proposalId !== undefined) opts.hub.notify(approval.workspaceId);
      return {
        feedbackId: res.id,
        ...(res.proposalId !== undefined ? { proposalId: res.proposalId } : {}),
      };
    } catch {
      log("warn", "falha ao registrar feedback de recusa de aprovação", { approvalId: approval.id });
      return {};
    }
  }

  const approvalHook: ApprovalDecisionHook = {
    async onPending(tx, pending) {
      await insertPendingApproval(tx, pending, {
        ttlMs,
        now: now(),
        recordAudit: writeAudit,
      });
    },
  };

  function attachGateway(gw: ToolGateway): void {
    gateway = gw;
  }

  function asToolDecider(): ToolDecider {
    return async (call): Promise<ToolDeciderResult | undefined> => {
      if (!gateway) return { outcome: "denied" };
      const decision = await gateway.evaluate({
        botId: call.botId,
        runId: call.runId,
        sessionId: call.sessionId,
        callId: call.callId,
        name: call.name,
        args: call.args,
      });
      if (decision.status === "pending") {
        opts.hub.notify(decision.pending.workspaceId);
        void opts.push?.notifyEvent(decision.pending.workspaceId, {
          kind: "approval",
          conversationId: decision.pending.conversationId,
          botId: decision.pending.botId,
          eventId: decision.pending.id,
        });
        return undefined;
      }
      if (decision.status === "allowed") {
        // As marcas do gateway seguem para o runner: conteúdo externo como dado e execução local (browser, #295).
        return {
          outcome: "allowed",
          ...(decision.result !== undefined ? { result: decision.result } : {}),
          ...(decision.untrusted ? { untrusted: true as const } : {}),
          ...(decision.source !== undefined ? { source: decision.source } : {}),
          ...(decision.executeLocally ? { executeLocally: true as const } : {}),
        };
      }
      return { outcome: decision.outcome };
    };
  }

  async function expireOverdue(workspaceId?: string): Promise<ApprovalRecord[]> {
    const expired = await expireOverdueApprovals(opts.sql, {
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      now: now(),
      recordAudit: writeAudit,
    });
    const workspaces = new Set<string>();
    for (const item of expired) {
      settleChannel(item, "expired");
      workspaces.add(item.workspaceId);
    }
    for (const ws of workspaces) opts.hub.notify(ws);
    return expired;
  }

  function startExpirySweep(intervalMs: number = DEFAULT_EXPIRY_SWEEP_MS): () => void {
    const ms = Math.max(1, Math.floor(intervalMs));
    let running = false;
    let stopped = false;
    const timer = setInterval(() => {
      if (stopped || running) return;
      running = true;
      void expireOverdue()
        .catch(() => {
          log("warn", "falha na varredura periódica de expiração de aprovações");
        })
        .finally(() => {
          running = false;
        });
    }, ms);
    timer.unref?.();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  async function list(
    workspaceId: string,
    options: ListApprovalsOptions,
  ): Promise<{ items: ApprovalCard[]; hasMore: boolean; lastCreatedAt?: string }> {
    await expireOverdue(workspaceId);
    return listApprovals(opts.sql, workspaceId, options);
  }

  async function get(workspaceId: string, approvalId: string): Promise<ApprovalCard | undefined> {
    const expired = await expireOverdueApprovals(opts.sql, {
      workspaceId,
      approvalId,
      now: now(),
      recordAudit: writeAudit,
    });
    if (expired.length > 0) {
      for (const item of expired) settleChannel(item, "expired");
      opts.hub.notify(workspaceId);
    }
    return getApprovalCard(opts.sql, workspaceId, approvalId);
  }

  async function getRecord(workspaceId: string, approvalId: string): Promise<ApprovalRecord | undefined> {
    return getApprovalRecord(opts.sql, workspaceId, approvalId);
  }

  async function consume(
    workspaceId: string,
    approvalId: string,
    providedArgs?: Readonly<Record<string, unknown>>,
  ): Promise<ConsumeResult> {
    const at = now();

    type ClaimOutcome =
      | {
          readonly ok: true;
          readonly approval: ApprovalRecord;
          readonly scope: VerifiedRunScope;
          readonly tool: ToolCatalogEntry;
          readonly args: Readonly<Record<string, unknown>>;
        }
      | {
          readonly ok: false;
          readonly reason: ConsumeDenyReason;
          readonly approval?: ApprovalRecord;
          readonly notifyWorkspace?: boolean;
          readonly settleOutcome?: "denied" | "expired";
        };

    let claim: ClaimOutcome;
    try {
      claim = await opts.sql.transaction(async (tx): Promise<ClaimOutcome> => {
        const [row] = await tx.query<RawApprovalRow>(
          `SELECT ${APPROVAL_COLUMNS}
             FROM tool_approval
            WHERE workspace_id = $1 AND id = $2
            FOR UPDATE`,
          [workspaceId, approvalId],
        );
        if (row === undefined) {
          return { ok: false, reason: "not_found" };
        }
        const current = toApprovalRecord(row as never);

        if (row.execution_state === "uncertain") {
          await writeAudit(tx, {
            workspaceId,
            actor: { type: "system", id: "approval-service" },
            botId: current.botId,
            action: "approval.consume_rejected",
            target: `approval:${current.id}`,
            purpose: "reconciliation_required",
            result: "denied",
            createdAt: at,
          });
          return { ok: false, reason: "reconciliation_required", approval: current };
        }

        if (row.consumed_at !== null || row.execution_state !== "none") {
          await writeAudit(tx, {
            workspaceId,
            actor: { type: "system", id: "approval-service" },
            botId: current.botId,
            action: "approval.consume_rejected",
            target: `approval:${current.id}`,
            purpose: "already_consumed",
            result: "denied",
            createdAt: at,
          });
          return { ok: false, reason: "already_consumed", approval: current };
        }

        if (row.state !== "approved") {
          return {
            ok: false,
            reason: row.state === "expired" ? "expired" : "not_approved",
            approval: current,
          };
        }

        // Helper para transitar aprovação ainda não consumida para `denied` ou `expired` quando a revalidação falha.
        async function rejectBeforeEffect(
          nextState: "denied" | "expired",
          purpose: string,
          reason: ConsumeDenyReason,
        ): Promise<ClaimOutcome> {
          const [updated] = await tx.query<RawApprovalRow>(
            `UPDATE tool_approval
                SET state = $3,
                    version = version + 1
              WHERE workspace_id = $1 AND id = $2 AND state = 'approved' AND consumed_at IS NULL
              RETURNING ${APPROVAL_COLUMNS}`,
            [workspaceId, approvalId, nextState],
          );
          if (updated === undefined) throw new Error("approval_reject_before_effect");
          const rec = toApprovalRecord(updated as never);
          await appendEvent(tx, workspaceId, "approval.changed", {
            id: rec.id,
            runId: rec.runId,
            state: nextState,
          });
          await writeAudit(tx, {
            workspaceId,
            actor: { type: "system", id: "approval-service" },
            botId: rec.botId,
            action: nextState === "expired" ? "approval.expired" : "approval.denied",
            target: `approval:${rec.id}`,
            purpose,
            result: "denied",
            createdAt: at,
          });
          return { ok: false, reason, approval: rec, notifyWorkspace: true, settleOutcome: nextState };
        }

        // 1. Expiração avaliada no relógio do servidor antes do efeito.
        if (toDate(row.expires_at).getTime() <= at.getTime()) {
          return rejectBeforeEffect("expired", "approval_expired", "expired");
        }

        // 2. Revogação do dispositivo que decidiu invalida o consumo pendente.
        if (row.decided_by_device_id !== null) {
          const [dev] = await tx.query<{ revoked_at: Date | string | null }>(
            "SELECT revoked_at FROM device WHERE workspace_id = $1 AND id = $2",
            [workspaceId, row.decided_by_device_id],
          );
          if (dev === undefined || dev.revoked_at !== null) {
            return rejectBeforeEffect("denied", "device_revoked", "device_revoked");
          }
        }

        // 3. Conferir integridade dos argumentos pelo hash SHA-256 (nunca aceitar parâmetros alterados).
        const candidateArgs = providedArgs ?? gateway?.getPendingArgs(current.runId, current.callId);
        if (!candidateArgs || !isPlainJsonObject(candidateArgs)) {
          return rejectBeforeEffect("denied", "missing_args", "missing_args");
        }
        const actualHash = hashToolArgs(candidateArgs);
        if (actualHash !== current.argsHash) {
          return rejectBeforeEffect("denied", "args_hash_mismatch", "args_hash_mismatch");
        }

        // 4. Revalidar escopo, vínculo bot↔projeto, turno ativo e política no gateway.
        if (!gateway) {
          return rejectBeforeEffect("denied", "missing_scope", "missing_scope");
        }
        const reval = await gateway.revalidate(
          {
            botId: current.botId,
            runId: current.runId,
            sessionId: current.sessionId,
            callId: current.callId,
            name: current.tool,
            args: candidateArgs,
            origin: { kind: current.originKind, untrusted: current.originUntrusted },
          },
          tx,
        );
        if (!reval.ok) {
          return rejectBeforeEffect("denied", reval.reason, reval.reason);
        }
        if (reval.argsHash !== current.argsHash) {
          return rejectBeforeEffect("denied", "args_hash_mismatch", "args_hash_mismatch");
        }

        // 5. Reivindicar consumo único antes de disparar o efeito externo.
        const [claimed] = await tx.query<RawApprovalRow>(
          `UPDATE tool_approval
              SET consumed_at = $3::timestamptz,
                  execution_state = 'running',
                  version = version + 1
            WHERE workspace_id = $1 AND id = $2 AND state = 'approved' AND consumed_at IS NULL
            RETURNING ${APPROVAL_COLUMNS}`,
          [workspaceId, approvalId, at.toISOString()],
        );
        if (claimed === undefined) {
          return { ok: false, reason: "already_consumed", approval: current };
        }

        await writeAudit(tx, {
          workspaceId,
          actor: current.decidedByDeviceId
            ? { type: "device", id: current.decidedByDeviceId }
            : { type: "system", id: "approval-service" },
          botId: current.botId,
          action: "approval.consumed",
          target: `approval:${current.id}`,
          purpose: "approved_execution",
          result: "allowed",
          createdAt: at,
        });

        return {
          ok: true,
          approval: toApprovalRecord(claimed as never),
          scope: reval.scope,
          tool: reval.tool,
          args: reval.args,
        };
      });
    } catch {
      log("error", "falha ao auditar ou reivindicar consumo de aprovação", { approvalId });
      return { ok: false, outcome: "denied", reason: "audit_failed" };
    }

    if (!claim.ok) {
      if (claim.notifyWorkspace) opts.hub.notify(workspaceId);
      if (claim.settleOutcome && claim.approval) settleChannel(claim.approval, claim.settleOutcome);
      const outcome = claim.reason === "expired" ? "expired" : "denied";
      return {
        ok: false,
        outcome,
        reason: claim.reason,
        ...(claim.reason === "reconciliation_required" ? { reconciliationRequired: true } : {}),
        ...(claim.approval !== undefined ? { approval: claim.approval } : {}),
      };
    }

    // Remove os argumentos efêmeros da memória antes do efeito externo.
    gateway?.clearPending(claim.approval.runId, claim.approval.callId);

    // 6. Executar o efeito externo fora da transação do banco.
    try {
      // Sem executor injetado, o do registro do gateway (`mcp.*`, com resultado não confiável; #284).
      let flags: ToolResultFlags = {};
      let result: unknown;
      if (opts.executeTool) {
        result = await opts.executeTool({
          scope: claim.scope,
          tool: claim.tool,
          callId: claim.approval.callId,
          args: claim.args,
        });
      } else {
        const out = await gateway?.runApproved?.({
          scope: claim.scope,
          tool: claim.tool,
          callId: claim.approval.callId,
          args: claim.args,
        });
        result = out?.result;
        if (out?.untrusted) flags = { untrusted: true, ...(out.source !== undefined ? { source: out.source } : {}) };
        if (out?.executeLocally) flags = { ...flags, executeLocally: true };
      }

      const settled = await opts.sql.transaction(async (tx) => {
        const [done] = await tx.query<RawApprovalRow>(
          `UPDATE tool_approval
              SET execution_state = 'succeeded'
            WHERE workspace_id = $1 AND id = $2
            RETURNING ${APPROVAL_COLUMNS}`,
          [workspaceId, approvalId],
        );
        if (done === undefined) throw new Error("approval_finish");
        await writeAudit(tx, {
          workspaceId,
          actor: { type: "bot", id: claim.approval.botId },
          botId: claim.approval.botId,
          action: "approval.executed",
          target: `approval:${claim.approval.id}`,
          purpose: "approved_execution",
          result: "succeeded",
          createdAt: now(),
        });
        return toApprovalRecord(done as never);
      });

      settleChannel(settled, "allowed", result, flags);
      return {
        ok: true,
        outcome: "allowed",
        ...(result !== undefined ? { result } : {}),
        approval: settled,
      };
    } catch {
      // Falha depois de iniciar o efeito externo -> resultado incerto: exige reconciliação antes de repetir.
      const uncertain = await opts.sql.transaction(async (tx) => {
        const [marked] = await tx.query<RawApprovalRow>(
          `UPDATE tool_approval
              SET execution_state = 'uncertain',
                  version = version + 1
            WHERE workspace_id = $1 AND id = $2
            RETURNING ${APPROVAL_COLUMNS}`,
          [workspaceId, approvalId],
        );
        if (marked === undefined) throw new Error("approval_uncertain");
        await appendEvent(tx, workspaceId, "approval.changed", {
          id: claim.approval.id,
          runId: claim.approval.runId,
          state: claim.approval.state,
        });
        await writeAudit(tx, {
          workspaceId,
          actor: { type: "system", id: "approval-service" },
          botId: claim.approval.botId,
          action: "approval.uncertain",
          target: `approval:${claim.approval.id}`,
          purpose: "reconciliation_required",
          result: "failed",
          createdAt: now(),
        });
        return toApprovalRecord(marked as never);
      });

      opts.hub.notify(workspaceId);
      settleChannel(uncertain, "failed");
      return {
        ok: false,
        outcome: "failed",
        reason: "uncertain_effect",
        reconciliationRequired: true,
        approval: uncertain,
      };
    }
  }

  async function decide(input: {
    workspaceId: string;
    approvalId: string;
    memberId: string;
    deviceId: string | null;
    version: number;
    decision: ApprovalDecisionKind;
    reason?: string;
  }): Promise<DecideResult> {
    let txResult: Awaited<ReturnType<typeof decideApprovalTx>>;
    try {
      txResult = await decideApprovalTx(opts.sql, {
        ...input,
        now: now(),
        recordAudit: writeAudit,
      });
    } catch {
      log("error", "falha ao auditar decisão de aprovação", { approvalId: input.approvalId });
      return { ok: false, reason: "audit_failed" };
    }

    if (txResult.changed) opts.hub.notify(input.workspaceId);

    if (!txResult.ok) {
      if (txResult.reason === "expired" && txResult.changed && txResult.approval) {
        settleChannel(txResult.approval, "expired");
      }
      return { ok: false, reason: txResult.reason };
    }

    const { approval, changed } = txResult;

    if (changed && approval.state === "denied") {
      settleChannel(approval, "denied");
      const fb = await recordRefusalLearning(approval);
      return {
        ok: true,
        card: toApprovalCard(recordToRowShape(approval)),
        approval,
        changed,
        ...(fb.feedbackId !== undefined ? { feedbackId: fb.feedbackId } : {}),
        ...(fb.proposalId !== undefined ? { proposalId: fb.proposalId } : {}),
      };
    }

    if (changed && approval.state === "approved" && autoConsume && gateway) {
      const pendingArgs = gateway.getPendingArgs(approval.runId, approval.callId);
      if (pendingArgs !== undefined) {
        const consumption = await consume(input.workspaceId, approval.id, pendingArgs);
        const latest = consumption.approval ?? approval;
        return {
          ok: true,
          card: toApprovalCard(recordToRowShape(latest)),
          approval: latest,
          changed,
          consumption,
        };
      }
    }

    return {
      ok: true,
      card: toApprovalCard(recordToRowShape(approval)),
      approval,
      changed,
    };
  }

  async function decideAsOwner(input: {
    workspaceId: string;
    approvalId: string;
    decision: ApprovalDecisionKind;
  }): Promise<DecideResult> {
    const [row] = await opts.sql.query<{ member_id: string; version: number }>(
      `SELECT m.id AS member_id, a.version FROM tool_approval a
         JOIN member m ON m.workspace_id = a.workspace_id AND m.role = 'owner'
        WHERE a.workspace_id = $1 AND a.id = $2`,
      [input.workspaceId, input.approvalId],
    );
    if (!row) return { ok: false, reason: "not_found" };
    return decide({ ...input, memberId: row.member_id, deviceId: null, version: Number(row.version) });
  }

  async function reconcile(input: {
    workspaceId: string;
    approvalId: string;
    memberId: string;
    deviceId: string;
    outcome: ReconciledOutcome;
  }): Promise<
    | { readonly ok: true; readonly approval: ApprovalRecord; readonly changed: boolean }
    | { readonly ok: false; readonly reason: "not_found" | "not_uncertain" | "device_revoked" | "audit_failed" }
  > {
    try {
      const res = await reconcileApprovalTx(opts.sql, {
        ...input,
        now: now(),
        recordAudit: writeAudit,
      });
      if (res.ok && res.changed) opts.hub.notify(input.workspaceId);
      return res;
    } catch {
      log("error", "falha ao auditar reconciliação de aprovação", { approvalId: input.approvalId });
      return { ok: false, reason: "audit_failed" };
    }
  }

  async function recover(): Promise<{ expired: ApprovalRecord[]; uncertain: ApprovalRecord[] }> {
    const res = await recoverApprovalsTx(opts.sql, { now: now(), recordAudit: writeAudit });
    const workspaces = new Set<string>();
    for (const item of res.expired) {
      settleChannel(item, "expired");
      workspaces.add(item.workspaceId);
    }
    for (const item of res.uncertain) {
      workspaces.add(item.workspaceId);
    }
    for (const ws of workspaces) opts.hub.notify(ws);
    return res;
  }

  return {
    approvalHook,
    attachGateway,
    asToolDecider,
    list,
    get,
    getRecord,
    decide,
    decideAsOwner,
    consume,
    reconcile,
    expireOverdue,
    startExpirySweep,
    recover,
  };
}

function recordToRowShape(rec: ApprovalRecord) {
  return {
    id: rec.id,
    workspace_id: rec.workspaceId,
    bot_id: rec.botId,
    project_id: rec.projectId,
    conversation_id: rec.conversationId,
    run_id: rec.runId,
    session_id: rec.sessionId,
    call_id: rec.callId,
    tool: rec.tool,
    tool_class: rec.toolClass,
    action: rec.action,
    target: rec.target,
    risk: rec.risk,
    cost: rec.cost ?? null,
    approval_reason: rec.approvalReason,
    origin_kind: rec.originKind,
    origin_untrusted: rec.originUntrusted,
    args_hash: rec.argsHash,
    state: rec.state,
    version: rec.version,
    created_at: rec.createdAt,
    expires_at: rec.expiresAt,
    decided_at: rec.decidedAt ?? null,
    decided_by_member_id: rec.decidedByMemberId ?? null,
    decided_by_device_id: rec.decidedByDeviceId ?? null,
    decision_reason: rec.decisionReason ?? null,
    consumed_at: rec.consumedAt ?? null,
    execution_state: rec.executionState,
    reconciled_at: rec.reconciledAt ?? null,
    reconciled_by_member_id: rec.reconciledByMemberId ?? null,
    reconciled_by_device_id: rec.reconciledByDeviceId ?? null,
    reconciled_outcome: rec.reconciledOutcome ?? null,
  };
}
