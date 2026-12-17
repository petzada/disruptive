/**
 * Validação estrutural dos argumentos das ferramentas do WhatsApp (contrato `bots-rpc.md` §M4 · WhatsApp; #291), sem
 * efeito nem dependência do gateway, para o catálogo (`tools/catalog.ts`) conferir antes da política.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** O schema da fila aceita até 4096 caracteres por envio. */
export const MAX_SEND_TEXT = 4096;
export const MAX_QUERY = 120;

const only = (args: Readonly<Record<string, unknown>>, keys: readonly string[]) =>
  Object.keys(args).every((key) => keys.includes(key));

export const chars = (value: string) => Array.from(value).length;

/** `whatsapp.list_chats {query?}`. */
export function validWhatsAppListArgs(args: Readonly<Record<string, unknown>>): boolean {
  if (!only(args, ["query"])) return false;
  return args.query === undefined || (typeof args.query === "string" && chars(args.query) <= MAX_QUERY);
}

/** `whatsapp.read {chatId, limit?:1..50}`. */
export function validWhatsAppReadArgs(args: Readonly<Record<string, unknown>>): boolean {
  if (!only(args, ["chatId", "limit"])) return false;
  if (typeof args.chatId !== "string" || !UUID.test(args.chatId)) return false;
  const limit = args.limit;
  return limit === undefined || (typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 50);
}

/** `whatsapp.send {chatId, text}`: só texto, de 1 a 4096 caracteres. */
export function validWhatsAppSendArgs(args: Readonly<Record<string, unknown>>): boolean {
  if (!only(args, ["chatId", "text"])) return false;
  if (typeof args.chatId !== "string" || !UUID.test(args.chatId)) return false;
  return typeof args.text === "string" && args.text.trim().length > 0 && chars(args.text) <= MAX_SEND_TEXT;
}
