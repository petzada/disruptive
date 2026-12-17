/**
 * Argumentos das ferramentas de e-mail e escopo de destinatários (contrato `bots-rpc.md` §M4 · E-mail; spec M4-02
 * §Regras de segurança 5; issue #287), sem efeito nem dependência do gateway, para o catálogo (`tools/catalog.ts`) e a
 * política (`tools/policy.ts`) conferirem antes de qualquer conexão.
 *
 * - `email.search {accountId, query?, from?, since?, limit?:1..20}` e `email.read {accountId, messageId}`.
 * - `email.send {accountId, to:string[1..10], subject, body, inReplyTo?}`. Não existe cópia, cópia oculta nem anexo:
 *   qualquer outra chave (`cc`, `bcc`, `attachments`…) torna a chamada inválida. Cada destinatário é um endereço só,
 *   sem nome, vírgula, quebra de linha nem caractere de controle (nada de injeção de cabeçalho).
 * - Escopo de destinatários: endereço exato ou `@dominio` exato; subdomínio não casa com o domínio pai.
 */
import { parseMessageId } from "./parse.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Destinatários por envio (`mail_outbox.recipients`: 1 a 10). */
export const MAX_RECIPIENTS = 10;
export const MAX_SUBJECT = 256;
/** `mail_outbox.body`: até 65536 caracteres. */
export const MAX_BODY = 65_536;
export const MAX_QUERY = 256;
const MAX_ADDRESS = 254;
/** `<id@host>` de RFC 5322, como `In-Reply-To` aceita (até 998 caracteres na coluna). */
const HEADER_MESSAGE_ID = /^<[^<>\s]{1,994}>$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: recusa caracteres de controle em assunto e corpo.
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: o assunto é uma linha só.
const CONTROL = /[\u0000-\u001f\u007f]/;
/** Endereço simples (sem nome, aspas, vírgula, ponto e vírgula, espaço ou colchetes angulares). */
const ADDRESS =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const only = (args: Readonly<Record<string, unknown>>, keys: readonly string[]) =>
  Object.keys(args).every((key) => keys.includes(key));

const uuidArg = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

/** Endereço de destinatário normalizado (minúsculas, sem espaços nas pontas) ou `null`. */
export function normalizeAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (value.length === 0 || value.length > MAX_ADDRESS || !ADDRESS.test(value)) return null;
  // O último rótulo do domínio é um TLD com letras (como `mail_recipient_scope.pattern` exige).
  return /\.[a-z]{2,}$/.test(value) ? value : null;
}

/** Os destinatários de `email.send` (ou do rascunho) normalizados e sem repetição, ou `null` se algum não serve. */
export function recipientsOf(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_RECIPIENTS) return null;
  const out: string[] = [];
  for (const item of raw) {
    const address = normalizeAddress(item);
    if (!address) return null;
    if (!out.includes(address)) out.push(address);
  }
  return out;
}

/** Destinatários de um rascunho de e-mail: o `target` traz os endereços separados por vírgula. */
export function draftRecipients(target: string): string[] | null {
  return recipientsOf(target.split(","));
}

/** `inReplyTo`: o id de `email.search` (`pasta:uidValidity:uid`) ou um `Message-ID` (`<id@host>`). */
export function validInReplyTo(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 998) return false;
  if (HEADER_MESSAGE_ID.test(value)) return true;
  try {
    parseMessageId(value);
    return true;
  } catch {
    return false;
  }
}

export function validSubject(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_SUBJECT && !CONTROL.test(value);
}

export function validBody(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_BODY &&
    !CONTROL_EXCEPT_NEWLINE.test(value)
  );
}

/** `email.search {accountId, query?, from?, since?, limit?:1..20}`. */
export function validEmailSearchArgs(args: Readonly<Record<string, unknown>>): boolean {
  if (!only(args, ["accountId", "query", "from", "since", "limit"]) || !uuidArg(args.accountId)) return false;
  const text = (value: unknown, max: number) =>
    value === undefined || (typeof value === "string" && value.length <= max && !CONTROL.test(value));
  if (!text(args.query, MAX_QUERY) || !text(args.from, MAX_ADDRESS)) return false;
  if (args.since !== undefined && (typeof args.since !== "string" || Number.isNaN(Date.parse(args.since))))
    return false;
  const limit = args.limit;
  return limit === undefined || (typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 20);
}

/** `email.read {accountId, messageId}`. */
export function validEmailReadArgs(args: Readonly<Record<string, unknown>>): boolean {
  if (!only(args, ["accountId", "messageId"]) || !uuidArg(args.accountId)) return false;
  if (typeof args.messageId !== "string" || args.messageId.length > 300) return false;
  try {
    parseMessageId(args.messageId);
    return true;
  } catch {
    return false;
  }
}

/** `email.send {accountId, to:string[1..10], subject, body, inReplyTo?}`, sem cópia, cópia oculta nem anexo. */
export function validEmailSendArgs(args: Readonly<Record<string, unknown>>): boolean {
  if (!only(args, ["accountId", "to", "subject", "body", "inReplyTo"]) || !uuidArg(args.accountId)) return false;
  if (recipientsOf(args.to) === null) return false;
  if (!validSubject(args.subject) || !validBody(args.body)) return false;
  return args.inReplyTo === undefined || validInReplyTo(args.inReplyTo);
}

/** Conta de uma chamada de e-mail (`accountId` em minúsculas) ou `null`. */
export function accountOf(args: Readonly<Record<string, unknown>>): string | null {
  return uuidArg(args.accountId) ? args.accountId.toLowerCase() : null;
}

/** Destino mostrado no cartão de aprovação: os destinatários, cortados em 256 caracteres. */
export function sendTarget(args: Readonly<Record<string, unknown>>): string | null {
  const recipients = recipientsOf(args.to);
  if (!recipients) return null;
  const joined = recipients.join(", ");
  return joined.length <= 256 ? joined : `${joined.slice(0, 255)}…`;
}

/** Chave de `allowedExternalTargets` para `email.send`: o padrão vale só na conta dele. */
export function mailTargetKey(accountId: string, pattern: string): string {
  return `${accountId.toLowerCase()}:${pattern}`;
}

/** O endereço casa com algum padrão (endereço exato ou `@dominio` exato; subdomínio não casa). */
export function recipientAllowed(patterns: ReadonlySet<string>, accountId: string, address: string): boolean {
  const at = address.lastIndexOf("@");
  if (at <= 0) return false;
  return patterns.has(mailTargetKey(accountId, address)) || patterns.has(mailTargetKey(accountId, address.slice(at)));
}

/** Filtro de remetente de uma rotina (`from`: endereços ou `@dominio`), com a mesma regra dos destinatários. */
export function senderMatches(rules: readonly string[], address: string | undefined): boolean {
  if (!address) return false;
  const a = address.toLowerCase();
  const domain = a.slice(a.lastIndexOf("@"));
  return rules.some((rule) => (rule.startsWith("@") ? domain === rule : a === rule));
}
