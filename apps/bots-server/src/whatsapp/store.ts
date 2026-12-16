/**
 * Acesso a dados dos níveis, padrões e ligações do dono no WhatsApp (spec M4-03; issue #289).
 *
 * Tudo é do workspace do dispositivo e só da conta ativa (`removed_at IS NULL`). As mutações rodam dentro da transação
 * da rota, que já segura `lockAuditChain` do workspace: as conferências (versão, segundo bot `auto`, grupo já ligado)
 * e a escrita ficam serializadas.
 */
import type { SqlExecutor } from "../db/client.ts";
import { isOwnerChat, materializeDefaults, type WhatsAppChatKind, type WhatsAppLevel } from "./scopes.ts";

export type WhatsAppDefaultLevel = "blocked" | "draft";

export interface ChatScopeItem {
  readonly botId: string;
  readonly projectId: string;
  readonly level: WhatsAppLevel;
  readonly version: number;
}

export interface DefaultItem {
  readonly projectId: string;
  readonly level: WhatsAppDefaultLevel;
  readonly version: number;
}

export interface LinkItem {
  readonly chatId: string;
  readonly botId: string;
  readonly projectId: string;
  readonly chatKind: "self" | "group";
  readonly createdAt: string;
}

type ChatRow = {
  id: string;
  account_id: string;
  kind: WhatsAppChatKind;
  owner_only: boolean;
};

/** Conversa da conta ativa do workspace; `FOR UPDATE` serializa mudanças de nível e ligação nela. */
async function findChat(sql: SqlExecutor, workspaceId: string, chatId: string, lock: boolean) {
  const [row] = await sql.query<ChatRow>(
    `SELECT c.id, c.account_id, c.kind, c.owner_only
       FROM whatsapp_chat c
       JOIN whatsapp_account a ON a.workspace_id = c.workspace_id AND a.id = c.account_id
      WHERE c.workspace_id = $1 AND c.id = $2 AND a.removed_at IS NULL${lock ? " FOR UPDATE OF c" : ""}`,
    [workspaceId, chatId],
  );
  return row ? { ...row, ownerOnly: row.owner_only } : undefined;
}

async function activeLink(sql: SqlExecutor, workspaceId: string, botId: string, projectId: string, lock: boolean) {
  const [row] = await sql.query(
    `SELECT 1 FROM bot_project
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND removed_at IS NULL${lock ? " FOR UPDATE" : ""}`,
    [workspaceId, botId, projectId],
  );
  return row !== undefined;
}

async function activeAccountId(sql: SqlExecutor, workspaceId: string): Promise<string | undefined> {
  const [row] = await sql.query<{ id: string }>(
    "SELECT id FROM whatsapp_account WHERE workspace_id = $1 AND removed_at IS NULL",
    [workspaceId],
  );
  return row?.id;
}

/**
 * Cria a conversa se ainda não existe e, se for de terceiros, aplica o padrão dos bots na mesma transação. Chamada
 * pelo webhook e pela importação de histórico ([4.3.2]); conversa já existente não muda de nível.
 */
export async function ensureChat(
  tx: SqlExecutor,
  input: {
    readonly workspaceId: string;
    readonly accountId: string;
    readonly jid: string;
    readonly kind: WhatsAppChatKind;
    readonly name?: string;
    readonly ownerOnly?: boolean;
  },
): Promise<{ id: string; created: boolean }> {
  const ownerOnly = input.kind === "group" && input.ownerOnly === true;
  const [inserted] = await tx.query<{ id: string }>(
    `INSERT INTO whatsapp_chat (workspace_id, account_id, jid, kind, name, owner_only)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (workspace_id, account_id, jid) DO NOTHING
     RETURNING id`,
    [input.workspaceId, input.accountId, input.jid, input.kind, input.name ?? "", ownerOnly],
  );
  if (inserted) {
    if (!isOwnerChat({ kind: input.kind, ownerOnly }))
      await materializeDefaults(tx, {
        workspaceId: input.workspaceId,
        accountId: input.accountId,
        chatId: inserted.id,
      });
    return { id: inserted.id, created: true };
  }
  const [existing] = await tx.query<{ id: string }>(
    "SELECT id FROM whatsapp_chat WHERE workspace_id = $1 AND account_id = $2 AND jid = $3",
    [input.workspaceId, input.accountId, input.jid],
  );
  if (!existing) throw new Error("whatsapp_chat");
  return { id: existing.id, created: false };
}

/**
 * Níveis gravados numa conversa de terceiros, um item por vínculo ativo de bot e projeto (projetos não arquivados).
 * Sem linha: `blocked` com `version: 0`. Conversa do dono: lista vazia (ali vale a ligação, não o nível).
 */
export async function listChatScopes(
  sql: SqlExecutor,
  workspaceId: string,
  chatId: string,
): Promise<ChatScopeItem[] | "not_found"> {
  const chat = await findChat(sql, workspaceId, chatId, false);
  if (!chat) return "not_found";
  if (isOwnerChat(chat)) return [];
  const rows = await sql.query<{
    bot_id: string;
    project_id: string;
    level: WhatsAppLevel | null;
    version: number | null;
  }>(
    `SELECT bp.bot_id, bp.project_id, s.level, s.version
       FROM bot_project bp
       JOIN bot b ON b.workspace_id = bp.workspace_id AND b.id = bp.bot_id
       JOIN project p ON p.workspace_id = bp.workspace_id AND p.id = bp.project_id
       LEFT JOIN whatsapp_scope s ON s.workspace_id = bp.workspace_id AND s.project_id = bp.project_id
        AND s.bot_id = bp.bot_id AND s.chat_id = $2
      WHERE bp.workspace_id = $1 AND bp.removed_at IS NULL AND p.archived_at IS NULL
      ORDER BY b.name, p.name, bp.bot_id, bp.project_id`,
    [workspaceId, chatId],
  );
  return rows.map((row) => ({
    botId: row.bot_id,
    projectId: row.project_id,
    level: row.level ?? "blocked",
    version: row.version ?? 0,
  }));
}

/**
 * Troca o nível de um bot numa conversa de terceiros, no projeto. `conflict` quando a versão diverge, quando outro bot
 * já é `auto` na conversa ou quando a conversa é do dono.
 */
export async function putChatScope(
  tx: SqlExecutor,
  input: {
    readonly workspaceId: string;
    readonly chatId: string;
    readonly botId: string;
    readonly projectId: string;
    readonly level: WhatsAppLevel;
    readonly version: number;
  },
): Promise<ChatScopeItem | "not_found" | "conflict"> {
  const chat = await findChat(tx, input.workspaceId, input.chatId, true);
  if (!chat) return "not_found";
  if (!(await activeLink(tx, input.workspaceId, input.botId, input.projectId, true))) return "not_found";
  if (isOwnerChat(chat)) return "conflict";
  const ids = [input.workspaceId, input.projectId, input.botId, input.chatId];
  const [current] = await tx.query<{ version: number }>(
    `SELECT version FROM whatsapp_scope
      WHERE workspace_id = $1 AND project_id = $2 AND bot_id = $3 AND chat_id = $4 FOR UPDATE`,
    ids,
  );
  if ((current?.version ?? 0) !== input.version) return "conflict";
  if (input.level === "auto") {
    // No máximo um bot `auto` por conversa (também garantido pelo índice único parcial).
    const [other] = await tx.query(
      `SELECT 1 FROM whatsapp_scope
        WHERE workspace_id = $1 AND chat_id = $4 AND level = 'auto' AND NOT (project_id = $2 AND bot_id = $3)`,
      ids,
    );
    if (other) return "conflict";
  }
  const [row] = await tx.query<{ version: number }>(
    current
      ? `UPDATE whatsapp_scope SET level = $5, version = version + 1, updated_at = now()
          WHERE workspace_id = $1 AND project_id = $2 AND bot_id = $3 AND chat_id = $4 RETURNING version`
      : `INSERT INTO whatsapp_scope (workspace_id, project_id, bot_id, chat_id, level)
         VALUES ($1, $2, $3, $4, $5) RETURNING version`,
    [...ids, input.level],
  );
  if (!row) throw new Error("whatsapp_scope");
  return { botId: input.botId, projectId: input.projectId, level: input.level, version: row.version };
}

/**
 * Padrões do bot para conversas novas, um item por projeto ativo (vínculo ativo e projeto não arquivado), na conta
 * ativa. Sem linha (ou sem conta): `blocked` com `version: 0`. Bot de outro workspace: `not_found`.
 */
export async function listDefaults(
  sql: SqlExecutor,
  workspaceId: string,
  botId: string,
): Promise<DefaultItem[] | "not_found"> {
  const [bot] = await sql.query("SELECT 1 FROM bot WHERE workspace_id = $1 AND id = $2", [workspaceId, botId]);
  if (!bot) return "not_found";
  const accountId = (await activeAccountId(sql, workspaceId)) ?? null;
  const rows = await sql.query<{ project_id: string; level: WhatsAppDefaultLevel | null; version: number | null }>(
    `SELECT bp.project_id, d.level, d.version
       FROM bot_project bp
       JOIN project p ON p.workspace_id = bp.workspace_id AND p.id = bp.project_id
       LEFT JOIN whatsapp_default d ON d.workspace_id = bp.workspace_id AND d.project_id = bp.project_id
        AND d.bot_id = bp.bot_id AND d.account_id = $3
      WHERE bp.workspace_id = $1 AND bp.bot_id = $2 AND bp.removed_at IS NULL AND p.archived_at IS NULL
      ORDER BY p.personal, p.name, bp.project_id`,
    [workspaceId, botId, accountId],
  );
  return rows.map((row) => ({ projectId: row.project_id, level: row.level ?? "blocked", version: row.version ?? 0 }));
}

/** Troca o padrão do bot no projeto, na conta ativa. Sem conta ativa ou vínculo inativo: `not_found`. */
export async function putDefault(
  tx: SqlExecutor,
  input: {
    readonly workspaceId: string;
    readonly botId: string;
    readonly projectId: string;
    readonly level: WhatsAppDefaultLevel;
    readonly version: number;
  },
): Promise<DefaultItem | "not_found" | "conflict"> {
  if (!(await activeLink(tx, input.workspaceId, input.botId, input.projectId, true))) return "not_found";
  const accountId = await activeAccountId(tx, input.workspaceId);
  if (!accountId) return "not_found";
  const ids = [input.workspaceId, input.projectId, input.botId, accountId];
  const [current] = await tx.query<{ version: number }>(
    `SELECT version FROM whatsapp_default
      WHERE workspace_id = $1 AND project_id = $2 AND bot_id = $3 AND account_id = $4 FOR UPDATE`,
    ids,
  );
  if ((current?.version ?? 0) !== input.version) return "conflict";
  const [row] = await tx.query<{ version: number }>(
    current
      ? `UPDATE whatsapp_default SET level = $5, version = version + 1, updated_at = now()
          WHERE workspace_id = $1 AND project_id = $2 AND bot_id = $3 AND account_id = $4 RETURNING version`
      : `INSERT INTO whatsapp_default (workspace_id, project_id, bot_id, account_id, level)
         VALUES ($1, $2, $3, $4, $5) RETURNING version`,
    [...ids, input.level],
  );
  if (!row) throw new Error("whatsapp_default");
  return { projectId: input.projectId, level: input.level, version: row.version };
}

/** Ligações do dono na conta ativa, só de vínculos ativos. */
export async function listLinks(sql: SqlExecutor, workspaceId: string): Promise<LinkItem[]> {
  const rows = await sql.query<{
    chat_id: string;
    bot_id: string;
    project_id: string;
    kind: "self" | "group";
    created_at: Date;
  }>(
    `SELECT l.chat_id, l.bot_id, l.project_id, c.kind, l.created_at
       FROM whatsapp_link l
       JOIN whatsapp_chat c ON c.workspace_id = l.workspace_id AND c.id = l.chat_id
       JOIN whatsapp_account a ON a.workspace_id = c.workspace_id AND a.id = c.account_id
       JOIN bot_project bp ON bp.workspace_id = l.workspace_id AND bp.bot_id = l.bot_id AND bp.project_id = l.project_id
      WHERE l.workspace_id = $1 AND a.removed_at IS NULL AND bp.removed_at IS NULL
      ORDER BY l.created_at, l.chat_id, l.bot_id`,
    [workspaceId],
  );
  return rows.map((row) => ({
    chatId: row.chat_id,
    botId: row.bot_id,
    projectId: row.project_id,
    chatKind: row.kind,
    createdAt: row.created_at.toISOString(),
  }));
}

/**
 * Liga um bot (no projeto) a uma conversa do dono. Só `self` ou grupo `owner_only`; um grupo liga exatamente um bot.
 * Repetir a ligação troca o projeto.
 */
export async function putLink(
  tx: SqlExecutor,
  input: { readonly workspaceId: string; readonly chatId: string; readonly botId: string; readonly projectId: string },
): Promise<LinkItem | "not_found" | "conflict"> {
  const chat = await findChat(tx, input.workspaceId, input.chatId, true);
  if (!chat) return "not_found";
  if (!(await activeLink(tx, input.workspaceId, input.botId, input.projectId, true))) return "not_found";
  if (!isOwnerChat(chat)) return "conflict";
  if (chat.kind === "group") {
    const [other] = await tx.query(
      "SELECT 1 FROM whatsapp_link WHERE workspace_id = $1 AND chat_id = $2 AND bot_id <> $3",
      [input.workspaceId, input.chatId, input.botId],
    );
    if (other) return "conflict";
  }
  const [row] = await tx.query<{ created_at: Date }>(
    `INSERT INTO whatsapp_link (workspace_id, chat_id, bot_id, project_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (workspace_id, chat_id, bot_id) DO UPDATE SET project_id = EXCLUDED.project_id
     RETURNING created_at`,
    [input.workspaceId, input.chatId, input.botId, input.projectId],
  );
  if (!row) throw new Error("whatsapp_link");
  return {
    chatId: input.chatId,
    botId: input.botId,
    projectId: input.projectId,
    chatKind: chat.kind === "self" ? "self" : "group",
    createdAt: row.created_at.toISOString(),
  };
}

/** Desfaz a ligação. Retorna o projeto da ligação removida, ou `not_found`. */
export async function deleteLink(
  tx: SqlExecutor,
  input: { readonly workspaceId: string; readonly chatId: string; readonly botId: string },
): Promise<{ projectId: string } | "not_found"> {
  const [row] = await tx.query<{ project_id: string }>(
    "DELETE FROM whatsapp_link WHERE workspace_id = $1 AND chat_id = $2 AND bot_id = $3 RETURNING project_id",
    [input.workspaceId, input.chatId, input.botId],
  );
  return row ? { projectId: row.project_id } : "not_found";
}
