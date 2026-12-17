/**
 * Fila de envio de e-mail (`mail_outbox`; spec M4-02 §Regras de segurança 6 a 8; issue #287), no mesmo desenho da fila
 * do WhatsApp (`whatsapp/outbox.ts`, #291):
 *
 * - **Uma vez só.** A linha é única por `(run_id, call_id)` (chamada de `email.send` permitida ou aprovada) e por
 *   `draft_id` (rascunho aprovado, gravado na mesma transação da aprovação). Repetir a chamada, o turno, a aprovação ou
 *   a `Idempotency-Key` devolve a mesma linha.
 * - **Trabalhador único.** Um envio por vez neste processo, e a linha é reivindicada (`queued` → `sending`) com
 *   `FOR UPDATE SKIP LOCKED` antes de falar com o servidor SMTP.
 * - **Envio incerto nunca repete.** Se a conversa SMTP cai ou estoura o prazo (inclusive depois do `DATA`), a linha
 *   fica `failed` com `uncertain`, e o dono decide reenviar. Se o processo cai com a linha em `sending`, a recuperação
 *   faz o mesmo. Só falha em que o servidor com certeza não aceitou (resposta 4xx, conexão recusada, Vault fora do ar)
 *   volta para a fila, até 3 tentativas; recusa definitiva (5xx, senha errada, TLS) vira `failed` sem repetir.
 * - **Confere antes de enviar.** Conta ativa, vínculo `bot_project` ativo e `mail_bot_access.can_send` do bot na conta
 *   (spec §Regras 7). Sem isso, `failed` com o motivo e nada sai.
 * - **Auditoria** (`lockAuditChain` + `appendAudit` na mesma transação) de cada envio, só com ids e o domínio do
 *   primeiro destinatário: nunca o corpo nem o endereço completo de terceiros. A senha sai do Vault com `vault.read`.
 */
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { errorCode, log } from "../log.ts";
import type { VaultSocket } from "../vault/client.ts";
import {
  type MailAdapterOptions,
  type MailCredentials,
  MailSendError,
  type OutgoingMail,
  sendMail,
} from "./adapter.ts";
import { MAX_BODY, MAX_RECIPIENTS, MAX_SUBJECT } from "./args.ts";
import { mailDomain, openMailPassword } from "./store.ts";

export const MAIL_OUTBOX_ACTOR = { type: "system", id: "mail-outbox" } as const;
export const MAX_ATTEMPTS = 3;
const RETRY_MS = 30_000;

export interface EnqueueMailInput {
  readonly workspaceId: string;
  readonly accountId: string;
  readonly botId: string;
  readonly recipients: readonly string[];
  readonly subject: string;
  readonly body: string;
  readonly inReplyTo?: string;
  /** Envio por ferramenta: único por `(runId, callId)`. */
  readonly runId?: string;
  readonly callId?: string;
  /** Rascunho aprovado: único por `draftId`. */
  readonly draftId?: string;
}

export class MailOutboxError extends Error {
  constructor(readonly code: "invalid_message") {
    super(code);
    this.name = "MailOutboxError";
  }
}

/**
 * Põe um envio na fila, uma vez só. Devolve a linha (nova ou a que já existia para a mesma chamada ou rascunho).
 * Destinatários, assunto e corpo fora dos limites da tabela: `MailOutboxError`.
 */
export async function enqueueMail(tx: SqlExecutor, input: EnqueueMailInput): Promise<{ id: string; created: boolean }> {
  if (
    input.recipients.length < 1 ||
    input.recipients.length > MAX_RECIPIENTS ||
    input.subject.length > MAX_SUBJECT ||
    input.body.trim().length === 0 ||
    input.body.length > MAX_BODY
  )
    throw new MailOutboxError("invalid_message");
  const runId = input.runId ?? null;
  const callId = input.callId ?? null;
  const draftId = input.draftId ?? null;
  const [row] = await tx.query<{ id: string }>(
    `INSERT INTO mail_outbox (workspace_id, account_id, bot_id, run_id, call_id, draft_id, recipients, subject, body,
                              in_reply_to)
     VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10)
     ON CONFLICT DO NOTHING RETURNING id`,
    [
      input.workspaceId,
      input.accountId,
      input.botId,
      runId,
      callId,
      draftId,
      [...input.recipients],
      input.subject,
      input.body,
      input.inReplyTo ?? null,
    ],
  );
  if (row) return { id: row.id, created: true };
  const [existing] = await tx.query<{ id: string }>(
    `SELECT id FROM mail_outbox
      WHERE workspace_id = $1
        AND (($2::uuid IS NOT NULL AND run_id = $2 AND call_id = $3) OR ($4::uuid IS NOT NULL AND draft_id = $4))
      LIMIT 1`,
    [input.workspaceId, runId, callId, draftId],
  );
  if (!existing) throw new Error("mail_outbox");
  return { id: existing.id, created: false };
}

export type MailSender = (account: MailCredentials, mail: OutgoingMail) => Promise<void>;

export interface MailOutboxDeps {
  readonly client: SqlClient;
  readonly socket: VaultSocket;
  readonly hub?: Pick<RealtimeHub, "notify">;
  /** Envio real (padrão: `sendMail` do adaptador com `adapter`). */
  readonly send?: MailSender;
  readonly adapter?: MailAdapterOptions;
  readonly clock?: () => Date;
}

type Claimed = {
  id: string;
  workspace_id: string;
  account_id: string;
  bot_id: string;
  run_id: string | null;
  draft_id: string | null;
  recipients: string[];
  subject: string;
  body: string;
  in_reply_to: string | null;
  attempts: number;
};

type AccountRow = {
  project_id: string;
  address: string;
  imap_host: string;
  smtp_host: string;
  smtp_port: 465 | 587;
  username: string;
  secret_id: string;
};

type Prepared =
  | { readonly kind: "send"; readonly row: Claimed; readonly account: MailCredentials; readonly from: string }
  | { readonly kind: "skip" }
  | { readonly kind: "none" };

type Outcome =
  | { state: "sent" }
  | { state: "queued"; code: string; retryAt: Date }
  | { state: "failed"; code: string; result: "failed" | "denied" };

export interface MailOutbox {
  /** Envia o que estiver vencido, um por vez. Devolve quantos envios terminaram (com sucesso ou não). */
  tick(): Promise<number>;
  /** Linhas presas em `sending` (o processo caiu no meio): `failed` com `uncertain`, sem reenviar. */
  recover(): Promise<number>;
  /** Roda `tick` a cada `intervalMs` até a função devolvida ser chamada. */
  start(intervalMs?: number): () => Promise<void>;
}

/** Purpose da auditoria: o domínio do primeiro destinatário (nunca o endereço), no formato aceito pela cadeia. */
function auditPurpose(prefix: string, recipients: readonly string[]): string {
  const domain = mailDomain(recipients[0] ?? "").replace(/[^a-z0-9.-]/g, "");
  const purpose = domain ? `${prefix}.${domain}` : prefix;
  return purpose.slice(0, 64).replace(/[.-]+$/, "");
}

export function createMailOutbox(deps: MailOutboxDeps): MailOutbox {
  const clock = deps.clock ?? (() => new Date());
  const send: MailSender = deps.send ?? ((account, mail) => sendMail(account, mail, deps.adapter ?? {}));
  let active: Promise<number> | undefined;

  async function finish(row: Claimed, outcome: Outcome): Promise<void> {
    await deps.client.transaction(async (tx) => {
      await lockAuditChain(tx, row.workspace_id);
      if (outcome.state === "sent") {
        await tx.query(
          `UPDATE mail_outbox SET state = 'sent', sent_at = $3::timestamptz, error_code = NULL
            WHERE workspace_id = $1 AND id = $2`,
          [row.workspace_id, row.id, clock().toISOString()],
        );
      } else if (outcome.state === "queued") {
        await tx.query(
          `UPDATE mail_outbox SET state = 'queued', error_code = $3, created_at = $4::timestamptz
            WHERE workspace_id = $1 AND id = $2`,
          [row.workspace_id, row.id, outcome.code, outcome.retryAt.toISOString()],
        );
      } else {
        await tx.query("UPDATE mail_outbox SET state = 'failed', error_code = $3 WHERE workspace_id = $1 AND id = $2", [
          row.workspace_id,
          row.id,
          outcome.code,
        ]);
      }
      await appendAudit(tx, {
        workspaceId: row.workspace_id,
        actor: MAIL_OUTBOX_ACTOR,
        botId: row.bot_id,
        action: `mail.message.${outcome.state}`,
        target: `mail_account:${row.account_id}`,
        purpose: auditPurpose(outcome.state === "sent" ? "outbox" : `outbox.${outcome.code}`, row.recipients),
        result: outcome.state === "sent" ? "succeeded" : outcome.state === "queued" ? "blocked" : outcome.result,
      });
    });
    deps.hub?.notify(row.workspace_id);
  }

  /**
   * O envio ainda vale agora (spec §Regras 7): conta ativa e não desligada, vínculo ativo do bot no projeto da conta e
   * `can_send`; para chamada de ferramenta, o turno é do mesmo projeto; para rascunho, o rascunho é do bot e da conta.
   */
  async function stillAllowed(tx: SqlExecutor, row: Claimed): Promise<AccountRow | string> {
    const [account] = await tx.query<AccountRow & { can_send: boolean; state: string }>(
      `SELECT a.project_id, a.address, a.imap_host, a.smtp_host, a.smtp_port, a.username, a.secret_id, a.state,
              x.can_send
         FROM mail_account a
         JOIN mail_bot_access x ON x.workspace_id = a.workspace_id AND x.account_id = a.id AND x.project_id = a.project_id
         JOIN bot_project bp ON bp.workspace_id = x.workspace_id AND bp.bot_id = x.bot_id AND bp.project_id = x.project_id
        WHERE a.workspace_id = $1 AND a.id = $2 AND x.bot_id = $3 AND a.removed_at IS NULL AND bp.removed_at IS NULL`,
      [row.workspace_id, row.account_id, row.bot_id],
    );
    if (!account) return "bot_not_in_project";
    if (account.state === "disabled") return "account_disabled";
    if (!account.can_send) return "send_not_allowed";
    const [origin] = await tx.query(
      row.draft_id !== null
        ? `SELECT 1 FROM decision_draft WHERE workspace_id = $1 AND id = $2 AND bot_id = $3 AND project_id = $4
             AND channel_kind = 'email' AND account_id = $5 AND state = 'approved'`
        : "SELECT 1 FROM bot_turn WHERE workspace_id = $1 AND run_id = $2 AND bot_id = $3 AND project_id = $4",
      row.draft_id !== null
        ? [row.workspace_id, row.draft_id, row.bot_id, account.project_id, row.account_id]
        : [row.workspace_id, row.run_id, row.bot_id, account.project_id],
    );
    return origin ? account : "bot_not_in_project";
  }

  async function prepare(): Promise<Prepared> {
    const [candidate] = await deps.client.query<{ id: string; workspace_id: string }>(
      `SELECT id, workspace_id FROM mail_outbox
        WHERE state = 'queued' AND created_at <= $1::timestamptz
        ORDER BY created_at, id LIMIT 1`,
      [clock().toISOString()],
    );
    if (!candidate) return { kind: "none" };
    return deps.client.transaction(async (tx): Promise<Prepared> => {
      await lockAuditChain(tx, candidate.workspace_id);
      const [row] = await tx.query<Claimed>(
        `UPDATE mail_outbox SET state = 'sending', attempts = attempts + 1
          WHERE id = (SELECT id FROM mail_outbox WHERE workspace_id = $1 AND id = $2 AND state = 'queued'
                       FOR UPDATE SKIP LOCKED)
          RETURNING id, workspace_id, account_id, bot_id, run_id, draft_id, recipients, subject, body, in_reply_to,
                    attempts`,
        [candidate.workspace_id, candidate.id],
      );
      if (!row) return { kind: "skip" };
      const allowed = await stillAllowed(tx, row);
      if (typeof allowed === "string") {
        await tx.query("UPDATE mail_outbox SET state = 'failed', error_code = $3 WHERE workspace_id = $1 AND id = $2", [
          row.workspace_id,
          row.id,
          allowed,
        ]);
        await appendAudit(tx, {
          workspaceId: row.workspace_id,
          actor: MAIL_OUTBOX_ACTOR,
          botId: row.bot_id,
          action: "mail.message.cancelled",
          target: `mail_account:${row.account_id}`,
          purpose: `outbox.${allowed}`,
          result: "denied",
        });
        return { kind: "skip" };
      }
      const secret = await openMailPassword(tx, deps.socket, {
        workspace_id: row.workspace_id,
        secret_id: allowed.secret_id,
        project_id: allowed.project_id,
      });
      if (typeof secret === "string") {
        // Sem senha, nada sai: volta para a fila (Vault fora) ou falha (segredo revogado), sem tocar no SMTP.
        const retry = secret === "unavailable" && row.attempts < MAX_ATTEMPTS;
        await tx.query(
          `UPDATE mail_outbox SET state = $3, error_code = $4, created_at = $5::timestamptz
            WHERE workspace_id = $1 AND id = $2`,
          [
            row.workspace_id,
            row.id,
            retry ? "queued" : "failed",
            `vault_${secret}`,
            new Date(clock().getTime() + RETRY_MS).toISOString(),
          ],
        );
        return { kind: "skip" };
      }
      return {
        kind: "send",
        row,
        from: allowed.address,
        account: {
          imapHost: allowed.imap_host,
          smtpHost: allowed.smtp_host,
          smtpPort: allowed.smtp_port,
          username: allowed.username,
          password: secret.password,
        },
      };
    });
  }

  async function sendOne(prepared: Extract<Prepared, { kind: "send" }>): Promise<void> {
    const { row } = prepared;
    try {
      await send(prepared.account, {
        from: prepared.from,
        to: row.recipients,
        subject: row.subject,
        text: row.body,
        ...(row.in_reply_to ? { inReplyTo: row.in_reply_to } : {}),
      });
    } catch (error) {
      const failure = error instanceof MailSendError ? error : new MailSendError("uncertain", "unknown");
      const retry = failure.sent === "no" && failure.code === "deferred" && row.attempts < MAX_ATTEMPTS;
      const transient = failure.sent === "no" && failure.code === "unreachable" && row.attempts < MAX_ATTEMPTS;
      await finish(
        row,
        retry || transient
          ? { state: "queued", code: failure.code, retryAt: new Date(clock().getTime() + RETRY_MS * row.attempts) }
          : { state: "failed", code: failure.code, result: "failed" },
      );
      log("warn", "envio de e-mail falhou", { code: failure.code });
      return;
    }
    await finish(row, { state: "sent" });
  }

  async function run(): Promise<number> {
    let done = 0;
    for (let guard = 0; guard < 50; guard++) {
      const prepared = await prepare();
      if (prepared.kind === "none") break;
      if (prepared.kind === "skip") continue;
      await sendOne(prepared);
      done += 1;
    }
    return done;
  }

  /** Um trabalhador só: uma chamada concorrente espera a que está em curso e não envia nada em paralelo. */
  async function tick(): Promise<number> {
    while (active) await active.catch(() => 0);
    const current = run();
    active = current;
    try {
      return await current;
    } finally {
      active = undefined;
    }
  }

  async function recover(): Promise<number> {
    const rows = await deps.client.query<Claimed>(
      `SELECT id, workspace_id, account_id, bot_id, run_id, draft_id, recipients, subject, body, in_reply_to, attempts
         FROM mail_outbox WHERE state = 'sending'`,
    );
    for (const row of rows) await finish(row, { state: "failed", code: "uncertain", result: "failed" });
    return rows.length;
  }

  function start(intervalMs = 2_000): () => Promise<void> {
    let stopped = false;
    let running: Promise<unknown> | undefined;
    const timer = setInterval(() => {
      if (stopped || running) return;
      running = tick()
        .catch((error) => log("error", "falha na fila de e-mail", { code: errorCode(error) }))
        .finally(() => {
          running = undefined;
        });
    }, intervalMs);
    timer.unref?.();
    return async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    };
  }

  return { tick, recover, start };
}
