/**
 * Contas de e-mail no banco, acesso dos bots e a senha no Vault (spec M4-02 §0020 e §Regras de segurança 1, 7 e 8;
 * issue #286).
 *
 * - Uma conta é de um projeto. Toda leitura filtra por workspace e `removed_at IS NULL`.
 * - A senha de app fica no Vault (finalidade `connector`, concessão ao projeto da conta). A conta guarda só o
 *   `secret_id`, que não sai em resposta, evento, auditoria nem log. O valor só é aberto por {@link openMailPassword},
 *   com `vault.read` na auditoria da mesma transação.
 * - O acesso de um bot vale só com vínculo ativo (`bot_project.removed_at IS NULL`) no projeto da conta e com a conta
 *   ativa: {@link mailAccessFor} é a checagem que as ferramentas da [4.2.2] usam.
 */
import {
  type MailAccount,
  type MailAccountState,
  type MailBotAccess,
  type MailCheckErrorCode,
  type MailSmtpPort,
  normalizeMailRecipient,
} from "../../../../packages/contracts/src/bots/mail.ts";
import { openConnectorSecret } from "../connectors/store.ts";
import type { SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import type { VaultSocket } from "../vault/client.ts";

export type MailAccountRow = {
  id: string;
  workspace_id: string;
  project_id: string;
  label: string;
  address: string;
  imap_host: string;
  imap_port: number;
  smtp_host: string;
  smtp_port: MailSmtpPort;
  username: string;
  secret_id: string;
  state: MailAccountState;
  error_code: MailCheckErrorCode | null;
  last_checked_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
};

const ACCOUNT_COLUMNS = `a.id, a.workspace_id, a.project_id, a.label, a.address, a.imap_host, a.imap_port,
  a.smtp_host, a.smtp_port, a.username, a.secret_id, a.state, a.error_code, a.last_checked_at, a.version,
  a.created_at, a.updated_at`;

const iso = (value: Date | null) => (value ? value.toISOString() : undefined);

/** Forma pública (contrato): sem senha nem `secretId`. */
export function toMailAccount(row: MailAccountRow): MailAccount {
  const lastCheckedAt = iso(row.last_checked_at);
  return {
    id: row.id,
    projectId: row.project_id,
    label: row.label,
    address: row.address,
    imapHost: row.imap_host,
    imapPort: 993,
    smtpHost: row.smtp_host,
    smtpPort: row.smtp_port,
    username: row.username,
    state: row.state,
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    version: row.version,
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Endereço da conta normalizado: minúsculas, sem espaços nas pontas, uma `@`. `null` se não serve. */
export function normalizeMailAddress(raw: string): string | null {
  const address = raw.trim().toLowerCase();
  if (address.length > 254 || !/^[^@\s]+@[a-z0-9.-]+\.[a-z0-9-]{2,}$/.test(address)) return null;
  return address;
}

/** Só o domínio de um endereço, para a auditoria (nunca o endereço completo de terceiros). */
export function mailDomain(address: string): string {
  const at = address.lastIndexOf("@");
  return at >= 0 ? address.slice(at + 1) : "";
}

/** O projeto existe no workspace (e, com `active`, não está arquivado). */
export async function mailProjectExists(
  sql: SqlExecutor,
  workspaceId: string,
  projectId: string,
  active: boolean,
): Promise<boolean> {
  const [row] = await sql.query(
    `SELECT 1 FROM project WHERE workspace_id = $1 AND id = $2${active ? " AND archived_at IS NULL" : ""}`,
    [workspaceId, projectId],
  );
  return row !== undefined;
}

/** Conta ativa do workspace. Com `lock`, trava a linha até o fim da transação. */
export async function getMailAccountRow(
  sql: SqlExecutor,
  workspaceId: string,
  id: string,
  lock = false,
): Promise<MailAccountRow | null> {
  const [row] = await sql.query<MailAccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM mail_account a
      WHERE a.workspace_id = $1 AND a.id = $2 AND a.removed_at IS NULL${lock ? " FOR UPDATE" : ""}`,
    [workspaceId, id],
  );
  return row ?? null;
}

/** Contas ativas do projeto, em ordem estável (`created_at`, `id`), depois da conta `afterId`. */
export async function listMailAccountRows(
  sql: SqlExecutor,
  workspaceId: string,
  projectId: string,
  limit: number,
  afterId?: string,
): Promise<{ items: MailAccountRow[]; hasMore: boolean }> {
  const rows = await sql.query<MailAccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM mail_account a
      WHERE a.workspace_id = $1 AND a.project_id = $2 AND a.removed_at IS NULL
        AND ($3::uuid IS NULL OR (a.created_at, a.id) >
          (SELECT created_at, id FROM mail_account WHERE workspace_id = $1 AND id = $3))
      ORDER BY a.created_at, a.id LIMIT $4`,
    [workspaceId, projectId, afterId ?? null, limit + 1],
  );
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

export async function mailAddressTaken(sql: SqlExecutor, workspaceId: string, projectId: string, address: string) {
  const [row] = await sql.query(
    "SELECT 1 FROM mail_account WHERE workspace_id = $1 AND project_id = $2 AND address = $3 AND removed_at IS NULL",
    [workspaceId, projectId, address],
  );
  return row !== undefined;
}

/**
 * O segredo serve para a conta: finalidade `connector`, não revogado e com concessão ao projeto. Só metadados: o
 * valor não é aberto aqui.
 */
export async function mailSecretUsable(
  sql: SqlExecutor,
  workspaceId: string,
  secretId: string,
  projectId: string,
): Promise<boolean> {
  const [row] = await sql.query(
    `SELECT 1 FROM vault_secret s
      WHERE s.workspace_id = $1 AND s.id = $2 AND s.purpose = 'connector' AND s.revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM vault_grant g WHERE g.workspace_id = s.workspace_id AND g.secret_id = s.id
                      AND g.purpose = 'connector' AND g.project_id = $3)`,
    [workspaceId, secretId, projectId],
  );
  return row !== undefined;
}

export async function insertMailAccount(
  tx: SqlExecutor,
  input: {
    workspaceId: string;
    projectId: string;
    label: string;
    address: string;
    imapHost: string;
    smtpHost: string;
    smtpPort: MailSmtpPort;
    username: string;
    secretId: string;
  },
): Promise<MailAccountRow> {
  const [created] = await tx.query<{ id: string }>(
    `INSERT INTO mail_account
       (workspace_id, project_id, label, address, imap_host, smtp_host, smtp_port, username, secret_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      input.workspaceId,
      input.projectId,
      input.label,
      input.address,
      input.imapHost,
      input.smtpHost,
      input.smtpPort,
      input.username,
      input.secretId,
    ],
  );
  const row = created && (await getMailAccountRow(tx, input.workspaceId, created.id));
  if (!row) throw new Error("mail_account");
  return row;
}

/** Atualiza campos da conta e soma 1 à versão. Devolve a linha nova. */
export async function updateMailAccount(
  tx: SqlExecutor,
  row: Pick<MailAccountRow, "workspace_id" | "id">,
  changes: Partial<{
    label: string;
    imapHost: string;
    smtpHost: string;
    smtpPort: MailSmtpPort;
    username: string;
    secretId: string;
    state: MailAccountState;
    errorCode: MailCheckErrorCode | null;
    checked: boolean;
    removed: boolean;
  }>,
): Promise<MailAccountRow> {
  const sets: string[] = ["version = version + 1", "updated_at = now()"];
  const params: unknown[] = [row.workspace_id, row.id];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (changes.label !== undefined) set("label", changes.label);
  if (changes.imapHost !== undefined) set("imap_host", changes.imapHost);
  if (changes.smtpHost !== undefined) set("smtp_host", changes.smtpHost);
  if (changes.smtpPort !== undefined) set("smtp_port", changes.smtpPort);
  if (changes.username !== undefined) set("username", changes.username);
  if (changes.secretId !== undefined) set("secret_id", changes.secretId);
  if (changes.state !== undefined) set("state", changes.state);
  if (changes.errorCode !== undefined) set("error_code", changes.errorCode);
  if (changes.checked) sets.push("last_checked_at = now()");
  if (changes.removed) sets.push("removed_at = now()");
  await tx.query(`UPDATE mail_account SET ${sets.join(", ")} WHERE workspace_id = $1 AND id = $2`, params);
  const [updated] = await tx.query<MailAccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM mail_account a WHERE a.workspace_id = $1 AND a.id = $2`,
    [row.workspace_id, row.id],
  );
  if (!updated) throw new Error("mail_account");
  return updated;
}

/** Grava `mail-account.changed` na transação da mudança. */
export function mailAccountChanged(
  tx: SqlExecutor,
  row: Pick<MailAccountRow, "workspace_id" | "id" | "project_id" | "state">,
) {
  return appendEvent(tx, row.workspace_id, "mail-account.changed", {
    accountId: row.id,
    projectId: row.project_id,
    state: row.state,
  });
}

/**
 * Abre a senha de app da conta no Vault (finalidade `connector`, com a concessão ao projeto da conta), gravando
 * `vault.read` na auditoria da mesma transação. Só o adaptador recebe o valor, na hora de conectar.
 */
export async function openMailPassword(
  tx: SqlExecutor,
  socket: VaultSocket,
  row: Pick<MailAccountRow, "workspace_id" | "secret_id" | "project_id">,
): Promise<{ password: string } | "not_found" | "unavailable"> {
  const opened = await openConnectorSecret(tx, socket, {
    workspaceId: row.workspace_id,
    secretId: row.secret_id,
    projectId: row.project_id,
  });
  return typeof opened === "string" ? opened : { password: opened.value };
}

// ---------------------------------------------------------------------------------------------------------------
// Acesso dos bots

/** O bot tem vínculo ativo com o projeto (`bot_project.removed_at IS NULL`). */
export async function botActiveInProject(
  sql: SqlExecutor,
  workspaceId: string,
  botId: string,
  projectId: string,
): Promise<boolean> {
  const [row] = await sql.query(
    `SELECT 1 FROM bot_project
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND removed_at IS NULL`,
    [workspaceId, botId, projectId],
  );
  return row !== undefined;
}

type AccessRow = { bot_id: string; can_read: boolean; can_send: boolean; version: number; recipients: string[] };

/**
 * Acesso de cada bot com vínculo ativo no projeto da conta, em ordem de nome. Bot sem linha gravada vem com tudo
 * `false` e `version: 0`. Um bot desvinculado some da lista, mesmo com linha gravada.
 */
export async function listMailBotAccess(
  sql: SqlExecutor,
  account: Pick<MailAccountRow, "workspace_id" | "id" | "project_id">,
): Promise<MailBotAccess[]> {
  const rows = await sql.query<AccessRow>(
    `SELECT bp.bot_id, COALESCE(x.can_read, false) AS can_read, COALESCE(x.can_send, false) AS can_send,
            COALESCE(x.version, 0) AS version,
            COALESCE((SELECT array_agg(r.pattern ORDER BY r.pattern) FROM mail_recipient_scope r
                       WHERE r.workspace_id = bp.workspace_id AND r.account_id = $2 AND r.bot_id = bp.bot_id),
                     '{}') AS recipients
       FROM bot_project bp
       JOIN bot b ON b.workspace_id = bp.workspace_id AND b.id = bp.bot_id
       LEFT JOIN mail_bot_access x
         ON x.workspace_id = bp.workspace_id AND x.account_id = $2 AND x.bot_id = bp.bot_id
      WHERE bp.workspace_id = $1 AND bp.project_id = $3 AND bp.removed_at IS NULL
      ORDER BY b.name, bp.bot_id`,
    [account.workspace_id, account.id, account.project_id],
  );
  return rows.map(toMailBotAccess);
}

function toMailBotAccess(row: AccessRow): MailBotAccess {
  return {
    botId: row.bot_id,
    canRead: row.can_read,
    canSend: row.can_send,
    recipients: [...row.recipients],
    version: row.version,
  };
}

/** Lista de destinatários normalizada e sem repetição, ou `null` se algum não casa com o padrão. */
export function normalizeRecipients(raw: readonly string[]): string[] | null {
  const out = new Set<string>();
  for (const item of raw) {
    const value = normalizeMailRecipient(item);
    if (!value) return null;
    out.add(value);
  }
  return [...out].sort();
}

/**
 * Grava o acesso de um bot à conta, trocando a lista de destinatários inteira. `version` é a do acesso (`0` cria).
 * Devolve `conflict` quando a versão diverge.
 */
export async function putMailBotAccess(
  tx: SqlExecutor,
  account: Pick<MailAccountRow, "workspace_id" | "id" | "project_id">,
  botId: string,
  input: { version: number; canRead: boolean; canSend: boolean; recipients: string[] },
): Promise<MailBotAccess | "conflict"> {
  const [current] = await tx.query<{ version: number }>(
    "SELECT version FROM mail_bot_access WHERE workspace_id = $1 AND account_id = $2 AND bot_id = $3 FOR UPDATE",
    [account.workspace_id, account.id, botId],
  );
  if ((current?.version ?? 0) !== input.version) return "conflict";
  if (current) {
    await tx.query(
      `UPDATE mail_bot_access SET can_read = $4, can_send = $5, version = version + 1, updated_at = now()
        WHERE workspace_id = $1 AND account_id = $2 AND bot_id = $3`,
      [account.workspace_id, account.id, botId, input.canRead, input.canSend],
    );
    await tx.query("DELETE FROM mail_recipient_scope WHERE workspace_id = $1 AND account_id = $2 AND bot_id = $3", [
      account.workspace_id,
      account.id,
      botId,
    ]);
  } else {
    await tx.query(
      `INSERT INTO mail_bot_access (workspace_id, account_id, bot_id, project_id, can_read, can_send)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [account.workspace_id, account.id, botId, account.project_id, input.canRead, input.canSend],
    );
  }
  if (input.recipients.length > 0)
    await tx.query(
      `INSERT INTO mail_recipient_scope (workspace_id, account_id, bot_id, pattern)
       SELECT $1, $2, $3, unnest($4::text[])`,
      [account.workspace_id, account.id, botId, input.recipients],
    );
  const [row] = await tx.query<{ version: number }>(
    "SELECT version FROM mail_bot_access WHERE workspace_id = $1 AND account_id = $2 AND bot_id = $3",
    [account.workspace_id, account.id, botId],
  );
  return {
    botId,
    canRead: input.canRead,
    canSend: input.canSend,
    recipients: [...input.recipients],
    version: row?.version ?? 1,
  };
}

/** Acesso efetivo de um bot a uma conta, no projeto do turno. */
export interface EffectiveMailAccess {
  accountId: string;
  address: string;
  state: MailAccountState;
  canRead: boolean;
  canSend: boolean;
  recipients: string[];
}

/**
 * Checagem de vínculo ativo (spec §Regras de segurança 7): a conta existe, não foi removida e é do projeto do turno;
 * o bot tem vínculo ativo nesse projeto; há linha em `mail_bot_access`. Qualquer condição faltando: `null`.
 */
export async function mailAccessFor(
  sql: SqlExecutor,
  input: { workspaceId: string; accountId: string; botId: string; projectId: string },
): Promise<EffectiveMailAccess | null> {
  const [row] = await sql.query<{
    address: string;
    state: MailAccountState;
    can_read: boolean;
    can_send: boolean;
    recipients: string[];
  }>(
    `SELECT a.address, a.state, x.can_read, x.can_send,
            COALESCE((SELECT array_agg(r.pattern ORDER BY r.pattern) FROM mail_recipient_scope r
                       WHERE r.workspace_id = x.workspace_id AND r.account_id = x.account_id AND r.bot_id = x.bot_id),
                     '{}') AS recipients
       FROM mail_account a
       JOIN mail_bot_access x ON x.workspace_id = a.workspace_id AND x.account_id = a.id AND x.project_id = a.project_id
       JOIN bot_project bp
         ON bp.workspace_id = x.workspace_id AND bp.bot_id = x.bot_id AND bp.project_id = x.project_id
      WHERE a.workspace_id = $1 AND a.id = $2 AND x.bot_id = $3 AND a.project_id = $4
        AND a.removed_at IS NULL AND bp.removed_at IS NULL`,
    [input.workspaceId, input.accountId, input.botId, input.projectId],
  );
  if (!row) return null;
  return {
    accountId: input.accountId,
    address: row.address,
    state: row.state,
    canRead: row.can_read,
    canSend: row.can_send,
    recipients: [...row.recipients],
  };
}
