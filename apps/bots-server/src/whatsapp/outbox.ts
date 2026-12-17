/**
 * Fila de envio do WhatsApp (`whatsapp_outbox`; spec M4-03 §Regras 8 e 10; #291).
 *
 * Inspirada em `D/packages/engine/src/whatsapp/send-queue.ts` (DougBot v0.8.38, AGPL-3.0): um envio por vez, em ordem,
 * com pausa entre eles, porque uma rajada na velocidade de máquina é o que faz o WhatsApp bloquear um número. Aqui a
 * fila mora no Postgres, para valer depois de um reinício:
 *
 * - **Uma vez só.** A linha é única por `(run_id, call_id)` (envio por ferramenta, resposta ou código de aprovação) e
 *   por `draft_id` (rascunho aprovado). Repetir a chamada, o turno ou a aprovação devolve a mesma linha.
 * - **Nunca duplica.** A linha passa a `sending` antes de falar com o gateway. Se o processo cai no meio, ela fica
 *   `failed` com `uncertain` na recuperação, e nada é reenviado sozinho. Só falha que com certeza não saiu (chave
 *   recusada, conta desconectada, destino recusado) volta para a fila, até 3 tentativas.
 * - **Humanizada.** Antes de cada envio, "digitando" por 2 a 8 s aleatórios; no máximo 1 envio a cada 3 s na conta.
 * - **Desconectada, espera.** Com a conta fora de `connected`, nada sai e nada se perde; ao voltar, o espaçamento de 3 s
 *   continua valendo, então não há rajada.
 * - **Confere antes de enviar.** Vínculo `bot_project` ativo e, em conversa de terceiros, nível diferente de `blocked`.
 * - **Auditoria** (`lockAuditChain` + `appendAudit` na mesma transação) de cada envio, só com ids: nunca o texto nem o
 *   número do terceiro. O texto de um código de aprovação é apagado da fila depois do envio.
 */
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { errorCode, log } from "../log.ts";
import type { VaultSocket } from "../vault/client.ts";
import { chars, MAX_SEND_TEXT } from "./args.ts";
import { type WhatsAppGateway, WhatsAppGatewayError } from "./gateway/types.ts";
import { humanizeWhatsAppText } from "./humanize.ts";
import { isOwnerChat, resolveLevel, type WhatsAppChatKind } from "./scopes.ts";
import { openApiKey, WHATSAPP_ACTOR } from "./secrets.ts";

export const MIN_GAP_MS = 3_000;
export const TYPING_MIN_MS = 2_000;
export const TYPING_MAX_MS = 8_000;
export const MAX_ATTEMPTS = 3;
/** Prefixo do `call_id` de um código de aprovação: o texto sai da fila depois do envio. */
export const PROMPT_CALL_PREFIX = "prompt:";
/** Prefixos de envios do sistema na conversa do dono: resposta do bot, aviso e confirmação de um comando. */
export const REPLY_CALL_PREFIX = "reply:";
export const NOTICE_CALL_PREFIX = "notice:";
export const ACK_CALL_PREFIX = "ack:";
const SCRUBBED = "[código de aprovação enviado]";

/** Falhas em que o gateway com certeza não enviou nada: podem voltar para a fila. */
const NOT_SENT = new Set(["unauthorized", "blocked_target", "not_found", "rejected", "conflict"]);

/** Corta um texto em pedaços de até 4096 caracteres (pontos de código), preferindo quebra de linha ou espaço. */
export function splitText(text: string, max = MAX_SEND_TEXT): string[] {
  const all = Array.from(text.trim());
  const parts: string[] = [];
  while (all.length > max) {
    let cut = max;
    for (let i = max; i > max / 2; i--) {
      if (all[i] === "\n" || all[i] === " ") {
        cut = i;
        break;
      }
    }
    parts.push(all.splice(0, cut).join("").trim());
  }
  const last = all.join("").trim();
  if (last) parts.push(last);
  return parts.filter((part) => part.length > 0);
}

export interface EnqueueInput {
  readonly workspaceId: string;
  readonly chatId: string;
  readonly botId: string;
  readonly text: string;
  /** Envio por ferramenta, resposta ou código: único por `(runId, callId)`. */
  readonly runId?: string;
  readonly callId?: string;
  /** Rascunho aprovado: único por `draftId`. */
  readonly draftId?: string;
  /** Tira frases feitas de robô (texto escrito pelo modelo). Rascunho aprovado e aviso do sistema saem como estão. */
  readonly humanize?: boolean;
  readonly now?: Date;
}

/**
 * Põe um envio na fila, uma vez só. Devolve a linha (nova ou a que já existia para a mesma chamada ou rascunho).
 * Texto vazio depois da humanização ou acima de 4096 caracteres é recusado com `invalid_text`.
 */
export async function enqueueSend(
  tx: SqlExecutor,
  input: EnqueueInput,
): Promise<{ id: string; created: boolean } | "invalid_text"> {
  const text = (input.humanize ? humanizeWhatsAppText(input.text) : input.text).trim();
  if (!text || chars(text) > MAX_SEND_TEXT) return "invalid_text";
  const runId = input.runId ?? null;
  const callId = input.callId ?? null;
  const draftId = input.draftId ?? null;
  const [row] = await tx.query<{ id: string }>(
    `INSERT INTO whatsapp_outbox (workspace_id, chat_id, bot_id, run_id, call_id, draft_id, text, not_before)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
     ON CONFLICT DO NOTHING RETURNING id`,
    [
      input.workspaceId,
      input.chatId,
      input.botId,
      runId,
      callId,
      draftId,
      text,
      (input.now ?? new Date()).toISOString(),
    ],
  );
  if (row) return { id: row.id, created: true };
  const [existing] = await tx.query<{ id: string }>(
    `SELECT id FROM whatsapp_outbox
      WHERE workspace_id = $1
        AND (($2::uuid IS NOT NULL AND run_id = $2 AND call_id = $3) OR ($4::uuid IS NOT NULL AND draft_id = $4))
      LIMIT 1`,
    [input.workspaceId, runId, callId, draftId],
  );
  if (!existing) throw new Error("whatsapp_outbox");
  return { id: existing.id, created: false };
}

export interface OutboxDeps {
  readonly client: SqlClient;
  readonly socket: VaultSocket;
  readonly gateway: WhatsAppGateway;
  readonly hub?: Pick<RealtimeHub, "notify">;
  readonly clock?: () => Date;
  /** Número em [0, 1): sorteia o tempo de "digitando". */
  readonly random?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

type Claimed = {
  id: string;
  workspace_id: string;
  chat_id: string;
  bot_id: string;
  run_id: string | null;
  call_id: string | null;
  draft_id: string | null;
  text: string;
  attempts: number;
  jid: string;
  kind: WhatsAppChatKind;
  owner_only: boolean;
  account_id: string;
  instance_id: string | null;
  api_secret_id: string;
};

type Prepared =
  | { readonly kind: "send"; readonly row: Claimed; readonly apiKey: string }
  | { readonly kind: "skip" }
  | { readonly kind: "none" };

export interface Outbox {
  /** Envia o que estiver vencido, um por vez. Devolve quantos envios terminaram (com sucesso ou não). */
  tick(): Promise<number>;
  /** Linhas presas em `sending` (o processo caiu no meio): `failed` com `uncertain`, sem reenviar. */
  recover(): Promise<number>;
  /** Roda `tick` a cada `intervalMs` até a função devolvida ser chamada. */
  start(intervalMs?: number): () => Promise<void>;
}

export function createOutbox(deps: OutboxDeps): Outbox {
  const clock = deps.clock ?? (() => new Date());
  const random = deps.random ?? Math.random;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  /** Último envio por conta, neste processo (a conferência no banco cobre o resto). */
  const lastSent = new Map<string, number>();

  async function finish(
    workspaceId: string,
    row: Pick<Claimed, "id" | "chat_id" | "bot_id" | "call_id">,
    outcome:
      | { state: "sent"; remoteId: string; at: Date }
      | { state: "queued"; code: string; retryAt: Date }
      | { state: "failed" | "cancelled"; code: string },
  ): Promise<void> {
    await deps.client.transaction(async (tx) => {
      await lockAuditChain(tx, workspaceId);
      const scrub = row.call_id?.startsWith(PROMPT_CALL_PREFIX) && outcome.state !== "queued";
      if (outcome.state === "sent") {
        await tx.query(
          `UPDATE whatsapp_outbox SET state = 'sent', remote_id = $3, sent_at = $4::timestamptz, error_code = NULL,
                  text = CASE WHEN $5 THEN $6 ELSE text END
            WHERE workspace_id = $1 AND id = $2`,
          [workspaceId, row.id, outcome.remoteId.slice(0, 128), outcome.at.toISOString(), scrub, SCRUBBED],
        );
      } else if (outcome.state === "queued") {
        await tx.query(
          `UPDATE whatsapp_outbox SET state = 'queued', not_before = $3::timestamptz, error_code = $4
            WHERE workspace_id = $1 AND id = $2`,
          [workspaceId, row.id, outcome.retryAt.toISOString(), outcome.code.slice(0, 64)],
        );
      } else {
        await tx.query(
          `UPDATE whatsapp_outbox SET state = $3, error_code = $4, text = CASE WHEN $5 THEN $6 ELSE text END
            WHERE workspace_id = $1 AND id = $2`,
          [workspaceId, row.id, outcome.state, outcome.code.slice(0, 64), scrub, SCRUBBED],
        );
      }
      await appendAudit(tx, {
        workspaceId,
        actor: WHATSAPP_ACTOR,
        botId: row.bot_id,
        action: outcome.state === "sent" ? "whatsapp.message.sent" : `whatsapp.message.${outcome.state}`,
        target: `whatsapp_chat:${row.chat_id}`,
        purpose: outcome.state === "sent" ? "outbox" : `outbox.${outcome.code}`,
        result: outcome.state === "sent" ? "succeeded" : outcome.state === "queued" ? "blocked" : "failed",
      });
    });
    deps.hub?.notify(workspaceId);
  }

  /**
   * O envio ainda vale agora (§Regras 10):
   * - conversa do dono: resposta e aviso só com a ligação `whatsapp_link` do bot ativa; código de aprovação só com a
   *   aprovação ainda pendente; confirmação de um comando (`ack:`) sempre;
   * - conversa de terceiros: vínculo `bot_project` ativo no projeto do turno (ou do rascunho) e nível diferente de
   *   `blocked`.
   */
  async function stillAllowed(tx: SqlExecutor, row: Claimed): Promise<string | null> {
    if (isOwnerChat({ kind: row.kind, ownerOnly: row.owner_only })) {
      if (row.call_id?.startsWith(ACK_CALL_PREFIX)) return null;
      if (row.call_id?.startsWith(PROMPT_CALL_PREFIX)) {
        const [open] = await tx.query(
          "SELECT 1 FROM tool_approval WHERE workspace_id = $1 AND id = $2 AND state = 'pending'",
          [row.workspace_id, row.call_id.slice(PROMPT_CALL_PREFIX.length)],
        );
        return open ? null : "approval_closed";
      }
      const [link] = await tx.query(
        `SELECT 1 FROM whatsapp_link l
           JOIN bot_project bp ON bp.workspace_id = l.workspace_id AND bp.bot_id = l.bot_id
                              AND bp.project_id = l.project_id AND bp.removed_at IS NULL
          WHERE l.workspace_id = $1 AND l.chat_id = $2 AND l.bot_id = $3`,
        [row.workspace_id, row.chat_id, row.bot_id],
      );
      return link ? null : "not_linked";
    }
    if (row.draft_id === null && row.run_id === null) return "bot_not_in_project";
    const [origin] = await tx.query<{ project_id: string; active: boolean }>(
      row.draft_id !== null
        ? `SELECT d.project_id, bp.removed_at IS NULL AS active FROM decision_draft d
             JOIN bot_project bp USING (workspace_id, bot_id, project_id)
            WHERE d.workspace_id = $1 AND d.id = $2 AND d.bot_id = $3`
        : `SELECT t.project_id, bp.removed_at IS NULL AS active FROM bot_turn t
             JOIN bot_project bp USING (workspace_id, bot_id, project_id)
            WHERE t.workspace_id = $1 AND t.run_id = $2 AND t.bot_id = $3`,
      [row.workspace_id, row.draft_id ?? row.run_id, row.bot_id],
    );
    if (!origin?.active) return "bot_not_in_project";
    const level = await resolveLevel(tx, {
      workspaceId: row.workspace_id,
      projectId: origin.project_id,
      botId: row.bot_id,
      chatId: row.chat_id,
    });
    return level === "blocked" ? "whatsapp_blocked" : null;
  }

  async function prepare(now: Date): Promise<Prepared> {
    const [candidate] = await deps.client.query<{ id: string; workspace_id: string; account_id: string }>(
      `SELECT o.id, o.workspace_id, a.id AS account_id
         FROM whatsapp_outbox o
         JOIN whatsapp_chat c ON c.workspace_id = o.workspace_id AND c.id = o.chat_id
         JOIN whatsapp_account a ON a.workspace_id = c.workspace_id AND a.id = c.account_id
        WHERE o.state = 'queued' AND o.not_before <= $1::timestamptz
          AND a.removed_at IS NULL AND a.state = 'connected' AND a.instance_id IS NOT NULL
        ORDER BY o.not_before, o.created_at, o.id
        LIMIT 1`,
      [now.toISOString()],
    );
    if (!candidate) return { kind: "none" };
    return deps.client.transaction(async (tx): Promise<Prepared> => {
      await lockAuditChain(tx, candidate.workspace_id);
      const [row] = await tx.query<Claimed>(
        `UPDATE whatsapp_outbox o SET state = 'sending', attempts = attempts + 1
           FROM whatsapp_chat c, whatsapp_account a
          WHERE o.workspace_id = $1 AND o.id = $2 AND o.state = 'queued'
            AND c.workspace_id = o.workspace_id AND c.id = o.chat_id
            AND a.workspace_id = c.workspace_id AND a.id = c.account_id
            AND a.removed_at IS NULL AND a.state = 'connected'
          RETURNING o.id, o.workspace_id, o.chat_id, o.bot_id, o.run_id, o.call_id, o.draft_id, o.text, o.attempts,
                    c.jid, c.kind, c.owner_only, a.id AS account_id, a.instance_id, a.api_secret_id`,
        [candidate.workspace_id, candidate.id],
      );
      if (!row) return { kind: "skip" };
      const refused = await stillAllowed(tx, row);
      if (refused) {
        await tx.query(
          "UPDATE whatsapp_outbox SET state = 'cancelled', error_code = $3 WHERE workspace_id = $1 AND id = $2",
          [row.workspace_id, row.id, refused],
        );
        await appendAudit(tx, {
          workspaceId: row.workspace_id,
          actor: WHATSAPP_ACTOR,
          botId: row.bot_id,
          action: "whatsapp.message.cancelled",
          target: `whatsapp_chat:${row.chat_id}`,
          purpose: `outbox.${refused}`,
          result: "denied",
        });
        return { kind: "skip" };
      }
      const apiKey = await openApiKey(tx, deps.socket, {
        workspaceId: row.workspace_id,
        secretId: row.api_secret_id,
        use: "send",
      });
      if (apiKey === "not_found" || apiKey === "unavailable") {
        // Sem chave, nada sai: volta para a fila (Vault fora) ou falha (chave revogada), sem tocar no gateway.
        await tx.query(
          `UPDATE whatsapp_outbox SET state = $3, error_code = $4, not_before = $5::timestamptz
            WHERE workspace_id = $1 AND id = $2`,
          [
            row.workspace_id,
            row.id,
            apiKey === "unavailable" && row.attempts < MAX_ATTEMPTS ? "queued" : "failed",
            `vault_${apiKey}`,
            new Date(now.getTime() + 30_000).toISOString(),
          ],
        );
        return { kind: "skip" };
      }
      return { kind: "send", row, apiKey };
    });
  }

  async function sendOne(prepared: Extract<Prepared, { kind: "send" }>): Promise<void> {
    const { row, apiKey } = prepared;
    const instanceId = row.instance_id ?? "";
    // No máximo um envio a cada 3 s na conta.
    const [recent] = await deps.client.query<{ at: Date | string | null }>(
      `SELECT max(o.sent_at) AS at FROM whatsapp_outbox o
         JOIN whatsapp_chat c ON c.workspace_id = o.workspace_id AND c.id = o.chat_id
        WHERE o.workspace_id = $1 AND c.account_id = $2 AND o.state = 'sent'`,
      [row.workspace_id, row.account_id],
    );
    const last = Math.max(lastSent.get(row.account_id) ?? 0, recent?.at ? new Date(recent.at).getTime() : 0);
    const typing = Math.round(TYPING_MIN_MS + random() * (TYPING_MAX_MS - TYPING_MIN_MS));
    const wait = Math.max(typing, last + MIN_GAP_MS - clock().getTime());
    try {
      await deps.gateway.sendTyping?.(apiKey, instanceId, { to: row.jid, ms: wait });
    } catch {
      // "Digitando" é melhor esforço: o envio sai mesmo sem ele.
    }
    await sleep(wait);
    let sent: { id: string; at: Date };
    try {
      sent = await deps.gateway.sendText(apiKey, instanceId, { to: row.jid, text: row.text });
    } catch (error) {
      const code = error instanceof WhatsAppGatewayError ? error.code : "uncertain";
      const certain = NOT_SENT.has(code);
      await finish(
        row.workspace_id,
        row,
        certain && row.attempts < MAX_ATTEMPTS
          ? { state: "queued", code, retryAt: new Date(clock().getTime() + 30_000 * row.attempts) }
          : { state: "failed", code: certain ? code : "uncertain" },
      );
      log("warn", "envio do whatsapp falhou", { code });
      return;
    }
    lastSent.set(row.account_id, clock().getTime());
    await finish(row.workspace_id, row, { state: "sent", remoteId: sent.id, at: clock() });
  }

  async function tick(): Promise<number> {
    let done = 0;
    for (let guard = 0; guard < 50; guard++) {
      const prepared = await prepare(clock());
      if (prepared.kind === "none") break;
      if (prepared.kind === "skip") continue;
      await sendOne(prepared);
      done += 1;
    }
    return done;
  }

  async function recover(): Promise<number> {
    const rows = await deps.client.query<{
      id: string;
      workspace_id: string;
      chat_id: string;
      bot_id: string;
      call_id: string | null;
    }>("SELECT id, workspace_id, chat_id, bot_id, call_id FROM whatsapp_outbox WHERE state = 'sending'");
    for (const row of rows) await finish(row.workspace_id, row, { state: "failed", code: "uncertain" });
    return rows.length;
  }

  function start(intervalMs = 1_000): () => Promise<void> {
    let stopped = false;
    let active: Promise<unknown> | undefined;
    const timer = setInterval(() => {
      if (stopped || active) return;
      active = tick()
        .catch((error) => log("error", "falha na fila do whatsapp", { code: errorCode(error) }))
        .finally(() => {
          active = undefined;
        });
    }, intervalMs);
    timer.unref?.();
    return async () => {
      stopped = true;
      clearInterval(timer);
      await active;
    };
  }

  return { tick, recover, start };
}
