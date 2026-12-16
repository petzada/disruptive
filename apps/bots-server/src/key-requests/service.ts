/**
 * Serviço de ciclo de vida de pedidos de chave (`secret.use`, spec M2-08, issue #224):
 * - Persiste pedidos retidos pelo gateway (`keyRequestHook`) sem criar aprovação genérica.
 * - Resolve pelo dono (`resolve`) conferindo finalidade, escopo mínimo e versão com lock transacional.
 * - Após resolver, revalida pelo `vaultResolver` e retoma a chamada retida uma única vez (`resumed_at`
 *   no Postgres, seguro após reinício).
 * - O `tool.result` entregue no canal de máquina carrega apenas `{ authorized: true, secretId, purpose,
 *   version, delivery: "vault_injection" | "proxy" }` — nunca o valor em claro do segredo.
 * - Recusa ou expiração informam o bot no canal com `denied` ou `expired`.
 */
import { appendAudit } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import type { MachineChannel } from "../machine/channel.ts";
import type { ToolOutcome } from "../machine/contracts.ts";
import type { MachineLogger } from "../machine/supervisor.ts";
import type { KeyRequestHook, ToolGateway } from "../tools/gateway.ts";
import type { Access } from "../vault/client.ts";
import type { VaultCaller, VaultResolver } from "../vault/resolve.ts";
import {
  type AuditRecorder,
  buildSecretUseToolResult,
  checkExistingSecretGrant,
  denyKeyRequestTx,
  expireOverdueKeyRequests,
  getKeyRequestCard,
  getKeyRequestRecord,
  type IdempotencyInput,
  insertPendingKeyRequest,
  isProxyOnlyPurpose,
  KEY_REQUEST_COLUMNS,
  KEY_REQUEST_TTL_MS,
  type KeyRequestCard,
  type KeyRequestRecord,
  type KeyRequestRow,
  type ListKeyRequestsOptions,
  listKeyRequests,
  resolveKeyRequestTx,
  type SecretUseToolResult,
  toKeyRequestRecord,
} from "./store.ts";

/** Intervalo padrão da varredura periódica de pedidos de chave vencidos (30 segundos). */
export const DEFAULT_KEY_REQUEST_EXPIRY_SWEEP_MS = 30_000;

export type MachineCallerResolver = (
  botId: string,
  runId: string,
  sessionId: string,
) => Extract<VaultCaller, { kind: "machine" }> | undefined;

export interface KeyRequestServiceOptions {
  readonly sql: SqlClient;
  readonly hub: RealtimeHub;
  readonly vaultResolver: VaultResolver;
  readonly channel?: MachineChannel;
  readonly resolveMachineCaller?: MachineCallerResolver;
  readonly ttlMs?: number;
  readonly autoResume?: boolean;
  readonly now?: () => Date;
  readonly recordAudit?: AuditRecorder;
  readonly log?: MachineLogger;
}

export type ResolveResult =
  | {
      readonly ok: true;
      readonly card: KeyRequestCard;
      readonly keyRequest?: KeyRequestRecord;
      readonly changed: boolean;
      readonly resumption?: ResumeResult;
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
        | "scope_expansion"
        | "audit_failed";
    };

export type DenyResult =
  | {
      readonly ok: true;
      readonly card: KeyRequestCard;
      readonly keyRequest?: KeyRequestRecord;
      readonly changed: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "conflict" | "expired" | "device_revoked" | "forbidden" | "audit_failed";
    };

export type ResumeResult =
  | {
      readonly ok: true;
      readonly outcome: "allowed";
      readonly result: SecretUseToolResult;
      readonly keyRequest: KeyRequestRecord;
    }
  | {
      readonly ok: false;
      readonly outcome: "denied";
      readonly reason:
        | "not_found"
        | "not_resolved"
        | "already_resumed"
        | "device_revoked"
        | "turn_inactive"
        | "vault_denied"
        | "vault_unavailable"
        | "audit_failed";
      readonly keyRequest?: KeyRequestRecord;
    };

export interface KeyRequestService {
  readonly keyRequestHook: KeyRequestHook;
  attachGateway(gateway: ToolGateway): void;
  list(
    workspaceId: string,
    options: ListKeyRequestsOptions,
  ): Promise<{ items: KeyRequestCard[]; hasMore: boolean; lastCreatedAt?: string }>;
  get(workspaceId: string, keyRequestId: string): Promise<KeyRequestCard | undefined>;
  getRecord(workspaceId: string, keyRequestId: string): Promise<KeyRequestRecord | undefined>;
  resolve(input: {
    workspaceId: string;
    keyRequestId: string;
    memberId: string;
    deviceId: string;
    secretId: string;
    access: Access;
    version: number;
    idempotency?: IdempotencyInput;
  }): Promise<ResolveResult>;
  deny(input: {
    workspaceId: string;
    keyRequestId: string;
    memberId: string;
    deviceId: string;
    version: number;
    idempotency?: IdempotencyInput;
  }): Promise<DenyResult>;
  /**
   * Revalida a concessão via `vaultResolver` e retoma a chamada retida uma única vez.
   * Seguro após reinício do servidor (`resumed_at` persistido no Postgres).
   */
  resume(workspaceId: string, keyRequestId: string): Promise<ResumeResult>;
  expireOverdue(workspaceId?: string): Promise<KeyRequestRecord[]>;
  startExpirySweep(intervalMs?: number): () => void;
  recover(): Promise<{ expired: KeyRequestRecord[] }>;
}

function recordToCard(rec: KeyRequestRecord): KeyRequestCard {
  const card: KeyRequestCard = {
    id: rec.id,
    botId: rec.botId,
    projectId: rec.projectId,
    runId: rec.runId,
    purpose: rec.purpose,
    state: rec.state,
    version: rec.version,
    expiresAt: rec.expiresAt,
  };
  if (rec.secretName !== undefined) card.secretName = rec.secretName;
  if (rec.secretId !== undefined) card.secretId = rec.secretId;
  if (rec.access !== undefined) card.access = rec.access;
  return card;
}

export function createKeyRequestService(opts: KeyRequestServiceOptions): KeyRequestService {
  const ttlMs = opts.ttlMs ?? KEY_REQUEST_TTL_MS;
  const autoResume = opts.autoResume ?? true;
  const now = opts.now ?? (() => new Date());
  const writeAudit = opts.recordAudit ?? appendAudit;
  const log = opts.log ?? (() => {});

  let gateway: ToolGateway | undefined;

  function settleChannel(
    req: Pick<KeyRequestRecord, "botId" | "runId" | "sessionId" | "callId">,
    outcome: ToolOutcome,
    result?: SecretUseToolResult,
  ): void {
    gateway?.clearPending(req.runId, req.callId);
    if (opts.channel) {
      opts.channel.toolResult(req.botId, req.runId, req.sessionId, req.callId, outcome, result);
    }
  }

  const keyRequestHook: KeyRequestHook = {
    async checkGrant(tx, input) {
      const granted = await checkExistingSecretGrant(tx, input);
      return granted ? ({ ...granted } as Record<string, unknown>) : null;
    },
    async onPending(tx, pending) {
      await insertPendingKeyRequest(tx, pending, {
        ttlMs,
        now: now(),
        recordAudit: writeAudit,
      });
    },
  };

  function attachGateway(gw: ToolGateway): void {
    gateway = gw;
  }

  async function expireOverdue(workspaceId?: string): Promise<KeyRequestRecord[]> {
    const expired = await expireOverdueKeyRequests(opts.sql, {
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

  function startExpirySweep(intervalMs: number = DEFAULT_KEY_REQUEST_EXPIRY_SWEEP_MS): () => void {
    const ms = Math.max(1, Math.floor(intervalMs));
    let running = false;
    let stopped = false;
    const timer = setInterval(() => {
      if (stopped || running) return;
      running = true;
      void expireOverdue()
        .catch(() => {
          log("warn", "falha na varredura periódica de expiração de pedidos de chave");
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
    options: ListKeyRequestsOptions,
  ): Promise<{ items: KeyRequestCard[]; hasMore: boolean; lastCreatedAt?: string }> {
    await expireOverdue(workspaceId);
    return listKeyRequests(opts.sql, workspaceId, options);
  }

  async function get(workspaceId: string, keyRequestId: string): Promise<KeyRequestCard | undefined> {
    const expired = await expireOverdueKeyRequests(opts.sql, {
      workspaceId,
      keyRequestId,
      now: now(),
      recordAudit: writeAudit,
    });
    if (expired.length > 0) {
      for (const item of expired) settleChannel(item, "expired");
      opts.hub.notify(workspaceId);
    }
    return getKeyRequestCard(opts.sql, workspaceId, keyRequestId);
  }

  async function getRecord(workspaceId: string, keyRequestId: string): Promise<KeyRequestRecord | undefined> {
    return getKeyRequestRecord(opts.sql, workspaceId, keyRequestId);
  }

  async function resume(workspaceId: string, keyRequestId: string): Promise<ResumeResult> {
    const at = now();

    type ClaimResult =
      | { readonly ok: true; readonly keyRequest: KeyRequestRecord }
      | {
          readonly ok: false;
          readonly reason: "not_found" | "not_resolved" | "already_resumed" | "device_revoked" | "turn_inactive";
          readonly keyRequest?: KeyRequestRecord;
          readonly settleDenied?: boolean;
        };

    let claim: ClaimResult;
    try {
      claim = await opts.sql.transaction(async (tx): Promise<ClaimResult> => {
        const [row] = await tx.query<KeyRequestRow>(
          `SELECT ${KEY_REQUEST_COLUMNS}
             FROM key_request
            WHERE workspace_id = $1 AND id = $2
            FOR UPDATE`,
          [workspaceId, keyRequestId],
        );
        if (row === undefined) return { ok: false, reason: "not_found" };
        const current = toKeyRequestRecord(row);

        if (row.resumed_at !== null) {
          return { ok: false, reason: "already_resumed", keyRequest: current };
        }
        if (row.state !== "resolved" || row.resolved_secret_id === null) {
          return { ok: false, reason: "not_resolved", keyRequest: current };
        }

        if (row.resolved_by_device_id !== null) {
          const [dev] = await tx.query<{ revoked_at: Date | string | null }>(
            "SELECT revoked_at FROM device WHERE workspace_id = $1 AND id = $2 FOR SHARE",
            [workspaceId, row.resolved_by_device_id],
          );
          if (dev === undefined || dev.revoked_at !== null) {
            await writeAudit(tx, {
              workspaceId,
              actor: { type: "system", id: "key-request-service" },
              botId: current.botId,
              action: "key_request.resume_denied",
              target: `key_request:${current.id}`,
              purpose: "device_revoked",
              result: "denied",
              createdAt: at,
            });
            return { ok: false, reason: "device_revoked", keyRequest: current, settleDenied: true };
          }
        }

        const [turn] = await tx.query<{ run_id: string }>(
          `SELECT t.run_id
             FROM bot_turn t
             JOIN bot_project bp USING (workspace_id, bot_id, project_id)
             JOIN bot_session s
               ON s.workspace_id = t.workspace_id
              AND s.id = t.session_id
              AND s.bot_id = t.bot_id
              AND s.project_id = t.project_id
              AND s.conversation_id = t.conversation_id
            WHERE t.workspace_id = $1
              AND t.bot_id = $2
              AND t.project_id = $3
              AND t.run_id = $4
              AND t.session_id = $5
              AND t.state = 'running'
              AND bp.removed_at IS NULL
            FOR SHARE`,
          [workspaceId, current.botId, current.projectId, current.runId, current.sessionId],
        );
        if (turn === undefined) {
          await writeAudit(tx, {
            workspaceId,
            actor: { type: "system", id: "key-request-service" },
            botId: current.botId,
            action: "key_request.resume_denied",
            target: `key_request:${current.id}`,
            purpose: "turn_inactive",
            result: "denied",
            createdAt: at,
          });
          return { ok: false, reason: "turn_inactive", keyRequest: current, settleDenied: true };
        }

        // Reivindica retomada única no Postgres antes de revalidar e responder no canal.
        const [claimed] = await tx.query<KeyRequestRow>(
          `UPDATE key_request
              SET resumed_at = $3::timestamptz
            WHERE workspace_id = $1 AND id = $2 AND state = 'resolved' AND resumed_at IS NULL
            RETURNING ${KEY_REQUEST_COLUMNS}`,
          [workspaceId, keyRequestId, at.toISOString()],
        );
        if (claimed === undefined) {
          return { ok: false, reason: "already_resumed", keyRequest: current };
        }

        return { ok: true, keyRequest: toKeyRequestRecord(claimed) };
      });
    } catch {
      log("error", "falha ao reivindicar retomada de pedido de chave", { keyRequestId });
      return { ok: false, outcome: "denied", reason: "audit_failed" };
    }

    if (!claim.ok) {
      if (claim.settleDenied && claim.keyRequest) {
        settleChannel(claim.keyRequest, "denied");
      }
      return {
        ok: false,
        outcome: "denied",
        reason: claim.reason,
        ...(claim.keyRequest !== undefined ? { keyRequest: claim.keyRequest } : {}),
      };
    }

    const req = claim.keyRequest;
    const secretId = req.secretId;
    if (secretId === undefined) {
      settleChannel(req, "denied");
      return { ok: false, outcome: "denied", reason: "not_resolved", keyRequest: req };
    }

    // Revalida pelo `vaultResolver` usando a identidade do bot e do turno ativo.
    // O valor em claro retornado pelo Vault é descartado imediatamente e nunca entra no `tool.result`.
    const machineCaller = opts.resolveMachineCaller?.(req.botId, req.runId, req.sessionId);
    const caller: VaultCaller = machineCaller ?? {
      kind: "bot_run",
      botId: req.botId,
      runId: req.runId,
      sessionId: req.sessionId,
    };

    let resolved: { value: string; version: number } | null;
    try {
      resolved = isProxyOnlyPurpose(req.purpose)
        ? await opts.vaultResolver.resolveForProxy(caller, secretId, req.purpose)
        : await opts.vaultResolver.resolveForInjection(caller, secretId, req.purpose);
    } catch {
      await opts.sql
        .transaction((tx) =>
          writeAudit(tx, {
            workspaceId,
            actor: { type: "system", id: "key-request-service" },
            botId: req.botId,
            action: "key_request.resume_denied",
            target: `key_request:${req.id}`,
            purpose: "vault_unavailable",
            result: "failed",
            createdAt: now(),
          }),
        )
        .catch(() => {});
      settleChannel(req, "denied");
      return { ok: false, outcome: "denied", reason: "vault_unavailable", keyRequest: req };
    }

    if (resolved === null) {
      await opts.sql
        .transaction((tx) =>
          writeAudit(tx, {
            workspaceId,
            actor: { type: "system", id: "key-request-service" },
            botId: req.botId,
            action: "key_request.resume_denied",
            target: `key_request:${req.id}`,
            purpose: "vault_denied",
            result: "denied",
            createdAt: now(),
          }),
        )
        .catch(() => {});
      settleChannel(req, "denied");
      return { ok: false, outcome: "denied", reason: "vault_denied", keyRequest: req };
    }

    // Apenas metadados seguros cruzam o canal; `resolved.value` nunca sai do servidor.
    const safeResult = buildSecretUseToolResult(secretId, req.purpose, resolved.version);
    try {
      await opts.sql.transaction((tx) =>
        writeAudit(tx, {
          workspaceId,
          actor: { type: "bot", id: req.botId },
          botId: req.botId,
          action: "key_request.resumed",
          target: `key_request:${req.id}`,
          purpose: req.purpose,
          result: "allowed",
          createdAt: now(),
        }),
      );
    } catch {
      settleChannel(req, "denied");
      return { ok: false, outcome: "denied", reason: "audit_failed", keyRequest: req };
    }

    settleChannel(req, "allowed", safeResult);
    return { ok: true, outcome: "allowed", result: safeResult, keyRequest: req };
  }

  async function resolve(input: {
    workspaceId: string;
    keyRequestId: string;
    memberId: string;
    deviceId: string;
    secretId: string;
    access: Access;
    version: number;
    idempotency?: IdempotencyInput;
  }): Promise<ResolveResult> {
    let txResult: Awaited<ReturnType<typeof resolveKeyRequestTx>>;
    try {
      txResult = await resolveKeyRequestTx(opts.sql, {
        ...input,
        now: now(),
        recordAudit: writeAudit,
      });
    } catch {
      log("error", "falha ao auditar ou resolver pedido de chave", { keyRequestId: input.keyRequestId });
      return { ok: false, reason: "audit_failed" };
    }

    if (txResult.changed) opts.hub.notify(input.workspaceId);

    if (!txResult.ok) {
      if (txResult.reason === "expired" && txResult.changed && txResult.keyRequest) {
        settleChannel(txResult.keyRequest, "expired");
      }
      return { ok: false, reason: txResult.reason };
    }

    if ("idempotentResponse" in txResult) {
      return {
        ok: true,
        card: txResult.idempotentResponse as unknown as KeyRequestCard,
        changed: false,
      };
    }

    const { keyRequest, changed } = txResult;
    if (changed && autoResume) {
      const resumption = await resume(input.workspaceId, keyRequest.id);
      const latest = resumption.keyRequest ?? keyRequest;
      return {
        ok: true,
        card: recordToCard(latest),
        keyRequest: latest,
        changed,
        resumption,
      };
    }

    return {
      ok: true,
      card: recordToCard(keyRequest),
      keyRequest,
      changed,
    };
  }

  async function deny(input: {
    workspaceId: string;
    keyRequestId: string;
    memberId: string;
    deviceId: string;
    version: number;
    idempotency?: IdempotencyInput;
  }): Promise<DenyResult> {
    let txResult: Awaited<ReturnType<typeof denyKeyRequestTx>>;
    try {
      txResult = await denyKeyRequestTx(opts.sql, {
        ...input,
        now: now(),
        recordAudit: writeAudit,
      });
    } catch {
      log("error", "falha ao auditar ou recusar pedido de chave", { keyRequestId: input.keyRequestId });
      return { ok: false, reason: "audit_failed" };
    }

    if (txResult.changed) opts.hub.notify(input.workspaceId);

    if (!txResult.ok) {
      if (txResult.reason === "expired" && txResult.changed && txResult.keyRequest) {
        settleChannel(txResult.keyRequest, "expired");
      }
      return { ok: false, reason: txResult.reason };
    }

    if ("idempotentResponse" in txResult) {
      return {
        ok: true,
        card: txResult.idempotentResponse as unknown as KeyRequestCard,
        changed: false,
      };
    }

    const { keyRequest, changed } = txResult;
    if (changed) {
      settleChannel(keyRequest, "denied");
    }

    return {
      ok: true,
      card: recordToCard(keyRequest),
      keyRequest,
      changed,
    };
  }

  async function recover(): Promise<{ expired: KeyRequestRecord[] }> {
    const expired = await expireOverdue();
    return { expired };
  }

  return {
    keyRequestHook,
    attachGateway,
    list,
    get,
    getRecord,
    resolve,
    deny,
    resume,
    expireOverdue,
    startExpirySweep,
    recover,
  };
}
