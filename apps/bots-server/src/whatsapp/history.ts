/**
 * Gravação de mensagens do WhatsApp e importação do histórico no pareamento (spec M4-03 [4.3.2]; ADR 0007: todas as
 * mensagens ficam no Postgres).
 *
 * Tudo que vem do WhatsApp é não confiável, inclusive nomes de contatos e grupos: entra cortado nos limites do schema,
 * nunca vai para log, auditoria ou evento, e só sai pelas rotas de leitura marcado `untrusted` com `source:
 * "whatsapp"`. A deduplicação é pelo `remote_id` da mensagem na conversa (`UNIQUE (workspace_id, chat_id,
 * remote_id)`): repetir um evento não grava nada de novo.
 *
 * Uma conversa nova recebe o padrão dos bots na mesma transação (`ensureChat`, de [4.3.1]).
 */
import type { SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import { isGroupJid, type WhatsAppInboundMessage } from "./gateway/types.ts";
import type { WhatsAppChatKind } from "./scopes.ts";
import { ensureChat } from "./store.ts";

const MAX_JID = 128;
const MAX_NAME = 120;
const MAX_TEXT = 65536;
/** Mais mensagens aceitas num pedaço de histórico; o resto do pedaço é ignorado. */
export const MAX_HISTORY_BATCH = 2000;

export interface AccountRef {
  readonly workspaceId: string;
  readonly accountId: string;
  /** Número do dono, quando já conectou: a conversa com ele mesmo é `self`. */
  readonly ownerJid: string | null;
}

/** Corta por caracteres (pontos de código), como o `char_length` do Postgres, e tira controles. */
function clip(value: string, max: number): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: tira caracteres de controle de texto externo.
  const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const chars = Array.from(clean);
  return chars.length > max ? chars.slice(0, max).join("") : clean;
}

export function chatKindOf(jid: string, ownerJid: string | null): WhatsAppChatKind {
  if (isGroupJid(jid)) return "group";
  if (ownerJid !== null && jid === ownerJid) return "self";
  return "direct";
}

/**
 * Grava mensagens de uma conta, criando as conversas que faltarem. Devolve, por conversa que ganhou mensagem nova, o
 * momento da mais recente, e já grava um `whatsapp-chat.changed` por conversa. Quem chama avisa o hub depois do
 * commit.
 */
export async function storeMessages(
  tx: SqlExecutor,
  account: AccountRef,
  messages: readonly WhatsAppInboundMessage[],
  /** Opcional: recebe os ids das mensagens realmente gravadas (novas), para o motor (#291). */
  insertedIds?: string[],
): Promise<Map<string, Date>> {
  const changed = new Map<string, Date>();
  const chats = new Map<string, string>();
  for (const message of messages.slice(0, MAX_HISTORY_BATCH)) {
    if (message.chatJid.length > MAX_JID || message.id.length > MAX_JID || message.id.length === 0) continue;
    if (Number.isNaN(message.sentAt.getTime())) continue;
    let chatId = chats.get(message.chatJid);
    if (chatId === undefined) {
      const kind = chatKindOf(message.chatJid, account.ownerJid);
      // Numa conversa direta, o nome é o que o contato informa; grupo sem nome no evento fica vazio.
      const name = kind === "direct" && !message.fromMe ? clip(message.senderName, MAX_NAME) : "";
      chatId = (
        await ensureChat(tx, {
          workspaceId: account.workspaceId,
          accountId: account.accountId,
          jid: message.chatJid,
          kind,
          name,
        })
      ).id;
      if (name)
        await tx.query("UPDATE whatsapp_chat SET name = $3 WHERE workspace_id = $1 AND id = $2 AND name = ''", [
          account.workspaceId,
          chatId,
          name,
        ]);
      chats.set(message.chatJid, chatId);
    }
    const sender = message.senderJid && message.senderJid.length <= MAX_JID ? message.senderJid : null;
    const senderName = message.fromMe ? null : clip(message.senderName, MAX_NAME) || null;
    const [inserted] = await tx.query<{ id: string }>(
      `INSERT INTO whatsapp_message (workspace_id, chat_id, remote_id, from_me, sender_jid, sender_name, kind, text, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
       ON CONFLICT (workspace_id, chat_id, remote_id) DO NOTHING
       RETURNING id`,
      [
        account.workspaceId,
        chatId,
        message.id,
        message.fromMe,
        sender,
        senderName,
        message.kind,
        clip(message.text, MAX_TEXT),
        message.sentAt.toISOString(),
      ],
    );
    if (!inserted) continue;
    insertedIds?.push(inserted.id);
    const previous = changed.get(chatId);
    if (!previous || previous < message.sentAt) changed.set(chatId, message.sentAt);
  }
  for (const [chatId, at] of changed) {
    const [row] = await tx.query<{ last_message_at: Date | string }>(
      `UPDATE whatsapp_chat SET last_message_at = GREATEST(coalesce(last_message_at, $3::timestamptz), $3::timestamptz)
        WHERE workspace_id = $1 AND id = $2 RETURNING last_message_at`,
      [account.workspaceId, chatId, at.toISOString()],
    );
    await appendEvent(tx, account.workspaceId, "whatsapp-chat.changed", {
      chatId,
      lastMessageAt: new Date(row?.last_message_at ?? at).toISOString(),
    });
  }
  return changed;
}

/**
 * Um pedaço do histórico do pareamento. No último (`done`), marca `history_imported_at` uma vez. Devolve se a conta
 * mudou (para o evento `whatsapp.changed`).
 */
export async function importHistory(
  tx: SqlExecutor,
  account: AccountRef,
  messages: readonly WhatsAppInboundMessage[],
  done: boolean,
): Promise<boolean> {
  await storeMessages(tx, account, messages);
  if (!done) return false;
  const [row] = await tx.query(
    `UPDATE whatsapp_account SET history_imported_at = now(), version = version + 1, updated_at = now()
      WHERE workspace_id = $1 AND id = $2 AND removed_at IS NULL AND history_imported_at IS NULL RETURNING id`,
    [account.workspaceId, account.accountId],
  );
  return row !== undefined;
}
