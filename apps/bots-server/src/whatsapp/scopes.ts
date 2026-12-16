/**
 * Resolução do nível de um bot numa conversa do WhatsApp (spec M4-03 §Resolução do nível; issue #289).
 *
 * `resolveLevel(projectId, botId, chatId)`:
 * 1. Conversa `self` ou grupo `owner_only`: não é de terceiros. Vale `whatsapp_link` (o dono fala com o bot ligado) e
 *    nunca há envio a terceiros por ela, então o nível é `blocked`.
 * 2. Vínculo `bot_project.removed_at IS NOT NULL`, conta fora de `connected` (ou removida) ou conversa de outro
 *    workspace: `blocked`.
 * 3. Linha em `whatsapp_scope`: o nível dela.
 * 4. Sem linha: `blocked`.
 *
 * O padrão de cada bot (`whatsapp_default`) é aplicado **uma vez**, quando a conversa chega pela primeira vez
 * (`materializeDefaults`, na mesma transação da criação da conversa). Mudar o padrão depois não altera conversas
 * existentes, e um bot adicionado ao projeto depois fica `blocked` nas conversas antigas.
 */
import type { SqlExecutor } from "../db/client.ts";

export type WhatsAppLevel = "blocked" | "draft" | "auto";
export type WhatsAppChatKind = "self" | "direct" | "group";

export interface LevelScope {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly botId: string;
}

/** Conversa do próprio dono (comigo mesmo ou grupo só dele): nunca é de terceiros. */
export function isOwnerChat(chat: { readonly kind: WhatsAppChatKind; readonly ownerOnly: boolean }): boolean {
  return chat.kind === "self" || (chat.kind === "group" && chat.ownerOnly);
}

/**
 * Condições comuns às leituras de nível: conversa de terceiros, conta ativa e conectada e vínculo ativo do bot no
 * projeto. `$1` é o workspace, `$2` o projeto e `$3` o bot.
 */
const EFFECTIVE_SCOPE = `
  FROM whatsapp_scope s
  JOIN whatsapp_chat c ON c.workspace_id = s.workspace_id AND c.id = s.chat_id
  JOIN whatsapp_account a ON a.workspace_id = c.workspace_id AND a.id = c.account_id
  JOIN bot_project bp ON bp.workspace_id = s.workspace_id AND bp.bot_id = s.bot_id AND bp.project_id = s.project_id
 WHERE s.workspace_id = $1 AND s.project_id = $2 AND s.bot_id = $3
   AND a.removed_at IS NULL AND a.state = 'connected'
   AND bp.removed_at IS NULL
   AND c.kind <> 'self' AND NOT c.owner_only`;

/** Nível efetivo de um bot numa conversa, no projeto. Qualquer condição faltando resolve para `blocked`. */
export async function resolveLevel(
  sql: SqlExecutor,
  input: LevelScope & { readonly chatId: string },
): Promise<WhatsAppLevel> {
  const [row] = await sql.query<{ level: WhatsAppLevel }>(`SELECT s.level ${EFFECTIVE_SCOPE} AND s.chat_id = $4`, [
    input.workspaceId,
    input.projectId,
    input.botId,
    input.chatId,
  ]);
  return row?.level ?? "blocked";
}

/**
 * Níveis efetivos diferentes de `blocked` de um bot no projeto, por conversa. Alimenta a política de envio do gateway
 * (`BotToolPolicy.whatsappLevels`): conversa fora do mapa é `blocked`.
 */
export async function resolveLevels(sql: SqlExecutor, input: LevelScope): Promise<Map<string, WhatsAppLevel>> {
  const rows = await sql.query<{ chat_id: string; level: WhatsAppLevel }>(
    `SELECT s.chat_id, s.level ${EFFECTIVE_SCOPE} AND s.level <> 'blocked'`,
    [input.workspaceId, input.projectId, input.botId],
  );
  return new Map(rows.map((row) => [row.chat_id, row.level]));
}

/**
 * Aplica o padrão dos bots a uma conversa recém-criada: grava `draft` para cada `(projeto, bot)` com
 * `whatsapp_default.level = 'draft'` na conta e vínculo ativo. Deve rodar na mesma transação que criou a conversa, e só
 * para conversa de terceiros. Retorna quantas linhas gravou.
 */
export async function materializeDefaults(
  tx: SqlExecutor,
  input: { readonly workspaceId: string; readonly accountId: string; readonly chatId: string },
): Promise<number> {
  const rows = await tx.query<{ bot_id: string }>(
    `INSERT INTO whatsapp_scope (workspace_id, project_id, bot_id, chat_id, level)
     SELECT d.workspace_id, d.project_id, d.bot_id, $3, 'draft'
       FROM whatsapp_default d
       JOIN bot_project bp ON bp.workspace_id = d.workspace_id AND bp.bot_id = d.bot_id AND bp.project_id = d.project_id
      WHERE d.workspace_id = $1 AND d.account_id = $2 AND d.level = 'draft' AND bp.removed_at IS NULL
     ON CONFLICT DO NOTHING
     RETURNING bot_id`,
    [input.workspaceId, input.accountId, input.chatId],
  );
  return rows.length;
}

/**
 * Bots ligados a uma conversa do dono (`self` ou grupo `owner_only`), com vínculo ativo e conta conectada. Conversa de
 * terceiros, grupo que deixou de ser só do dono ou conta desconectada: nenhum.
 */
export async function linkedBots(
  sql: SqlExecutor,
  input: { readonly workspaceId: string; readonly chatId: string },
): Promise<{ botId: string; projectId: string }[]> {
  const rows = await sql.query<{ bot_id: string; project_id: string }>(
    `SELECT l.bot_id, l.project_id
       FROM whatsapp_link l
       JOIN whatsapp_chat c ON c.workspace_id = l.workspace_id AND c.id = l.chat_id
       JOIN whatsapp_account a ON a.workspace_id = c.workspace_id AND a.id = c.account_id
       JOIN bot_project bp ON bp.workspace_id = l.workspace_id AND bp.bot_id = l.bot_id AND bp.project_id = l.project_id
      WHERE l.workspace_id = $1 AND l.chat_id = $2
        AND a.removed_at IS NULL AND a.state = 'connected' AND bp.removed_at IS NULL
        AND (c.kind = 'self' OR (c.kind = 'group' AND c.owner_only))
      ORDER BY l.created_at, l.bot_id`,
    [input.workspaceId, input.chatId],
  );
  return rows.map((row) => ({ botId: row.bot_id, projectId: row.project_id }));
}
