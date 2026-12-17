/**
 * Aprovação por texto na conversa comigo mesmo (spec M4-03 §Regras 7; #291).
 *
 * - Quando um turno do dono vindo do WhatsApp retém uma chamada (`tool_approval` pendente), um código de 6 dígitos
 *   aleatórios vai para a conversa comigo mesmo pela fila. Só o hash (`sha256(id:código)`) fica em `whatsapp_prompt`,
 *   com a mesma validade da aprovação.
 * - `aprovar <código>` ou `negar <código>` só vale na conversa comigo mesmo, numa mensagem `from_me` **confirmada no
 *   gateway** (`classifyMessageOrigin`). O código é de uso único; cada código errado conta um erro em todos os pedidos
 *   abertos, e o pedido trava no 5º erro.
 * - Gasto, pedido de chave ou permissão, merge e deploy nunca são decididos por WhatsApp: o aviso manda decidir no app.
 * - A decisão passa pela mesma rota de `tool_approval` (`ApprovalService.decideAsOwner`: versão, idempotência,
 *   auditoria e retomada única). Cada criação, acerto e erro grava `lockAuditChain` + `appendAudit`, sem o código.
 */
import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import type { ToolClass } from "../tools/catalog.ts";
import type { PendingToolCall } from "../tools/gateway.ts";
import { ACK_CALL_PREFIX, enqueueSend, NOTICE_CALL_PREFIX, PROMPT_CALL_PREFIX } from "./outbox.ts";
import { WHATSAPP_ACTOR } from "./secrets.ts";

export const APPROVAL_COMMAND = /^\s*(aprovar|negar)\s+(\d{6})\s*[.!]?\s*$/i;
export const MAX_FAILED_ATTEMPTS = 5;

const NEVER_BY_TEXT_CLASSES: ReadonlySet<ToolClass> = new Set(["spend", "merge", "deploy"]);
const NEVER_BY_TEXT_TOOLS = /^(secret|vault|permission|key)[._]|^git\.merge|deploy/;

/** Gasto, chave, permissão, merge e deploy nunca são aprovados por WhatsApp. */
export function textApprovable(call: { readonly tool: string; readonly toolClass: string }): boolean {
  return !NEVER_BY_TEXT_CLASSES.has(call.toolClass as ToolClass) && !NEVER_BY_TEXT_TOOLS.test(call.tool);
}

export function parseApprovalCommand(text: string): { decision: "approve" | "deny"; code: string } | null {
  const match = APPROVAL_COMMAND.exec(text);
  if (!match?.[1] || !match[2]) return null;
  return { decision: match[1].toLowerCase() === "aprovar" ? "approve" : "deny", code: match[2] };
}

export function promptCodeHash(promptId: string, code: string): Buffer {
  return createHash("sha256").update(`${promptId.toLowerCase()}:${code}`).digest();
}

const hhmm = (date: Date) =>
  `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`;

/** Conversa comigo mesmo da conta ativa e conectada. */
async function selfChat(tx: SqlExecutor, workspaceId: string): Promise<string | null> {
  const [row] = await tx.query<{ id: string }>(
    `SELECT c.id FROM whatsapp_chat c
       JOIN whatsapp_account a ON a.workspace_id = c.workspace_id AND a.id = c.account_id
      WHERE c.workspace_id = $1 AND c.kind = 'self' AND a.removed_at IS NULL AND a.state = 'connected'
      ORDER BY c.created_at LIMIT 1`,
    [workspaceId],
  );
  return row?.id ?? null;
}

export interface TextApprovalDeps {
  readonly client: SqlClient;
  readonly hub?: Pick<RealtimeHub, "notify">;
  /** `ApprovalService.decideAsOwner`. */
  readonly decide: (input: {
    workspaceId: string;
    approvalId: string;
    decision: "approve" | "deny";
  }) => Promise<{ ok: boolean }>;
  readonly clock?: () => Date;
  /** Código de 6 dígitos (injetável nos testes). */
  readonly newCode?: () => string;
}

export interface TextApprovals {
  /** Gancho do gateway, depois do que persiste a `tool_approval` (mesma transação). */
  onPending(tx: SqlExecutor, pending: PendingToolCall): Promise<void>;
  /**
   * Trata `aprovar|negar <código>` numa mensagem já gravada. Quem chama garante: conversa comigo mesmo, `from_me` e
   * mensagem confirmada no gateway. Devolve o que aconteceu (para os testes e o log).
   */
  handleCommand(input: {
    readonly workspaceId: string;
    readonly chatId: string;
    readonly messageId: string;
    readonly text: string;
  }): Promise<"approved" | "denied" | "wrong_code" | "not_text_approvable" | "failed" | "ignored">;
}

export function createTextApprovals(deps: TextApprovalDeps): TextApprovals {
  const clock = deps.clock ?? (() => new Date());
  const newCode = deps.newCode ?? (() => String(randomInt(0, 1_000_000)).padStart(6, "0"));

  async function onPending(tx: SqlExecutor, pending: PendingToolCall): Promise<void> {
    if (pending.origin.kind !== "owner" || pending.origin.untrusted || !pending.origin.whatsappChatId) return;
    const [approval] = await tx.query<{ id: string; expires_at: Date | string; target: string; name: string }>(
      `SELECT a.id, a.expires_at, a.target, b.name FROM tool_approval a
         JOIN bot b ON b.workspace_id = a.workspace_id AND b.id = a.bot_id
        WHERE a.workspace_id = $1 AND a.run_id = $2 AND a.call_id = $3 AND a.state = 'pending'`,
      [pending.workspaceId, pending.runId, pending.callId],
    );
    if (!approval) return;
    const chatId = await selfChat(tx, pending.workspaceId);
    if (!chatId) return;
    await lockAuditChain(tx, pending.workspaceId);
    const approvalId = approval.id.toLowerCase();
    const what = `${pending.tool} (${approval.target})`;
    if (!textApprovable(pending)) {
      await enqueueSend(tx, {
        workspaceId: pending.workspaceId,
        chatId,
        botId: pending.botId,
        runId: pending.runId,
        callId: `${NOTICE_CALL_PREFIX}${approvalId}`,
        text: `[aprovação] ${approval.name} pediu ${what}. Este pedido só pode ser decidido no app.`,
      });
      return;
    }
    const promptId = randomUUID();
    const code = newCode();
    const expiresAt = new Date(approval.expires_at);
    await tx.query(
      `INSERT INTO whatsapp_prompt (id, workspace_id, approval_id, code_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5::timestamptz)`,
      [promptId, pending.workspaceId, approvalId, promptCodeHash(promptId, code), expiresAt.toISOString()],
    );
    await enqueueSend(tx, {
      workspaceId: pending.workspaceId,
      chatId,
      botId: pending.botId,
      runId: pending.runId,
      callId: `${PROMPT_CALL_PREFIX}${approvalId}`,
      text: `[aprovação] ${approval.name} pede ${what}. Responda "aprovar ${code}" ou "negar ${code}" até ${hhmm(expiresAt)}.`,
    });
    await appendAudit(tx, {
      workspaceId: pending.workspaceId,
      actor: WHATSAPP_ACTOR,
      botId: pending.botId,
      action: "whatsapp.prompt.created",
      target: `approval:${approvalId}`,
      purpose: "text_approval",
      result: "succeeded",
    });
  }

  type Open = { id: string; approval_id: string; bot_id: string; run_id: string; tool: string; tool_class: string };

  async function handleCommand(input: {
    readonly workspaceId: string;
    readonly chatId: string;
    readonly messageId: string;
    readonly text: string;
  }) {
    const command = parseApprovalCommand(input.text);
    if (!command) return "ignored" as const;
    const now = clock();
    const outcome = await deps.client.transaction(async (tx) => {
      const [chat] = await tx.query(
        "SELECT 1 FROM whatsapp_chat WHERE workspace_id = $1 AND id = $2 AND kind = 'self'",
        [input.workspaceId, input.chatId],
      );
      if (!chat) return { kind: "ignored" as const };
      await lockAuditChain(tx, input.workspaceId);
      const open = await tx.query<Open & { code_hash: Uint8Array }>(
        `SELECT p.id, p.approval_id, p.code_hash, a.bot_id, a.run_id, a.tool, a.tool_class
           FROM whatsapp_prompt p
           JOIN tool_approval a ON a.workspace_id = p.workspace_id AND a.id = p.approval_id
          WHERE p.workspace_id = $1 AND p.used_at IS NULL AND p.expires_at > $2::timestamptz
            AND p.failed_attempts < $3 AND a.state = 'pending' AND a.expires_at > $2::timestamptz
          ORDER BY p.created_at, p.id
          FOR UPDATE OF p`,
        [input.workspaceId, now.toISOString(), MAX_FAILED_ATTEMPTS],
      );
      const hit = open.find((row) => {
        const stored = Buffer.from(row.code_hash);
        const given = promptCodeHash(row.id, command.code);
        return stored.length === given.length && timingSafeEqual(stored, given);
      });
      const base = { workspaceId: input.workspaceId, actor: WHATSAPP_ACTOR, purpose: "text_approval" } as const;
      if (!hit) {
        if (open.length > 0)
          await tx.query(
            `UPDATE whatsapp_prompt SET failed_attempts = LEAST(failed_attempts + 1, $3)
              WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
            [input.workspaceId, open.map((row) => row.id), MAX_FAILED_ATTEMPTS],
          );
        await appendAudit(tx, {
          ...base,
          botId: open[0]?.bot_id ?? null,
          action: "whatsapp.prompt.failed",
          target: `whatsapp_chat:${input.chatId}`,
          result: "denied",
        });
        return { kind: "wrong" as const, ...(open[0] ? { ack: open[0] } : {}) };
      }
      await tx.query("UPDATE whatsapp_prompt SET used_at = $3::timestamptz WHERE workspace_id = $1 AND id = $2", [
        input.workspaceId,
        hit.id,
        now.toISOString(),
      ]);
      const allowed = textApprovable({ tool: hit.tool, toolClass: hit.tool_class });
      await appendAudit(tx, {
        ...base,
        botId: hit.bot_id,
        action: "whatsapp.prompt.used",
        target: `approval:${hit.approval_id}`,
        result: allowed ? "allowed" : "denied",
      });
      return { kind: allowed ? ("hit" as const) : ("refused" as const), ack: hit };
    });
    if (outcome.kind === "ignored") return "ignored" as const;

    let result: "approved" | "denied" | "wrong_code" | "not_text_approvable" | "failed";
    if (outcome.kind === "wrong") result = "wrong_code";
    else if (outcome.kind === "refused") result = "not_text_approvable";
    else {
      const decided = await deps
        .decide({ workspaceId: input.workspaceId, approvalId: outcome.ack.approval_id, decision: command.decision })
        .catch(() => ({ ok: false }));
      result = !decided.ok ? "failed" : command.decision === "approve" ? "approved" : "denied";
    }

    const ack = "ack" in outcome ? outcome.ack : undefined;
    if (ack) {
      const text = {
        approved: "[aprovação] Aprovado.",
        denied: "[aprovação] Negado.",
        wrong_code: "[aprovação] Código inválido ou expirado. Nada foi decidido.",
        not_text_approvable: "[aprovação] Este pedido só pode ser decidido no app.",
        failed: "[aprovação] Não deu para decidir agora. Confira no app.",
      }[result];
      await deps.client
        .transaction((tx) =>
          enqueueSend(tx, {
            workspaceId: input.workspaceId,
            chatId: input.chatId,
            botId: ack.bot_id,
            runId: ack.run_id,
            callId: `${ACK_CALL_PREFIX}${input.messageId}`,
            text,
          }),
        )
        .catch(() => undefined);
    }
    deps.hub?.notify(input.workspaceId);
    return result;
  }

  return { onPending, handleCommand };
}
