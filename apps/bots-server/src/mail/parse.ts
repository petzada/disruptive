/**
 * Partes puras do adaptador IMAP/SMTP (spec M4-02 [4.2.1]; issue #286): ids de mensagem, critérios de busca, MIME
 * para `MailMessage`, cabeçalhos de resposta e classificação de erros. Sem sockets, então tudo é testado sem servidor.
 *
 * Portado do agentes.chat (`packages/adapters/src/{imap-parse,mail}.ts`, desktop-v0.9.12; ver THIRD_PARTY_NOTICES.md),
 * sem Composio, pastas por papel, encaminhamento nem telemetria. Mudanças: texto limitado a 64 KB por mensagem (spec
 * §Regras de segurança 4), busca de até 20 mensagens e erros do provedor reduzidos a códigos curtos, sem o texto dele.
 *
 * Todo texto que sai daqui (remetente, assunto, corpo, nomes de anexos) é conteúdo externo não confiável: quem entrega
 * ao modelo marca `untrusted` e delimita ([4.2.2]).
 */
import type { MessageStructureObject, SearchObject } from "imapflow";
import { type AddressObject, type EmailAddress, simpleParser } from "mailparser";
import type { MailCheckErrorCode } from "../../../../packages/contracts/src/bots/mail.ts";
import { htmlToText } from "./html-text.ts";

/** Texto de uma mensagem cortado aqui (spec §Regras de segurança 4: 64 KB por mensagem). */
export const MAX_TEXT_CHARS = 64 * 1024;
export const SNIPPET_CHARS = 200;
/** `email.search` devolve até 20 mensagens (`limit` 1..20). */
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 20;

// ---------------------------------------------------------------------------------------------------------------
// Tipos

export interface MailAddress {
  name?: string;
  /** Minúsculas. */
  address: string;
}

export interface MailAttachment {
  /** Número da parte IMAP. */
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface MailSummary {
  /** `pasta:uidValidity:uid`, estável enquanto a mensagem existir. */
  id: string;
  folder: string;
  from: MailAddress | null;
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  /** ISO 8601. */
  date: string;
  /** Até ~200 caracteres de texto. */
  snippet: string;
  unread: boolean;
  hasAttachments: boolean;
}

export interface MailMessage extends MailSummary {
  /** Texto (HTML convertido), até {@link MAX_TEXT_CHARS}. */
  text: string;
  truncated: boolean;
  replyTo: MailAddress[];
  /** `Message-ID` e `References` (RFC 5322), para responder na mesma conversa. */
  messageIdHeader?: string;
  references?: string[];
  attachments: MailAttachment[];
}

export interface MailQuery {
  /** Pasta; ausente, a caixa de entrada. */
  folder?: string;
  /** Endereço ou `@dominio`. */
  from?: string;
  subject?: string;
  /** Texto livre no corpo ou no assunto. */
  text?: string;
  /** Data ISO (inclusiva). */
  since?: string;
  /** 1 a 20, padrão 20. Mais novas primeiro. */
  limit?: number;
}

/** Falha de caixa de correio sem senha nem texto do provedor: só o código. */
export class MailError extends Error {
  constructor(
    readonly code: MailCheckErrorCode | "message_gone" | "invalid_message_id" | "invalid_query" | "failed",
    readonly retryable = false,
  ) {
    super(code);
    this.name = "MailError";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Ids de mensagem: `<pasta>:<uidValidity>:<uid>`, pasta com percent-encoding.

export interface ImapMessageRef {
  folder: string;
  uidValidity: number;
  uid: number;
}

export function encodeMessageId(ref: ImapMessageRef): string {
  return `${encodeURIComponent(ref.folder)}:${ref.uidValidity}:${ref.uid}`;
}

export function parseMessageId(id: string): ImapMessageRef {
  const match = /^([^:]+):(\d{1,20}):(\d{1,10})$/.exec(id);
  if (!match) throw new MailError("invalid_message_id");
  let folder: string;
  try {
    folder = decodeURIComponent(match[1] ?? "");
  } catch {
    throw new MailError("invalid_message_id");
  }
  const uidValidity = Number(match[2]);
  const uid = Number(match[3]);
  if (!folder || !Number.isSafeInteger(uidValidity) || !Number.isSafeInteger(uid) || uid < 1) {
    throw new MailError("invalid_message_id");
  }
  return { folder, uidValidity, uid };
}

// ---------------------------------------------------------------------------------------------------------------
// Busca

export function searchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_SEARCH_LIMIT;
  return Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(limit)));
}

/** MailQuery → IMAP SEARCH (FROM, SUBJECT, TEXT, SINCE). Sem critério, ALL. */
export function queryToSearch(query: MailQuery): SearchObject {
  const search: SearchObject = {};
  const text = (value: string | undefined) => value?.trim() || undefined;
  const from = text(query.from);
  const subject = text(query.subject);
  const body = text(query.text);
  if (from) search.from = from;
  if (subject) search.subject = subject;
  if (body) search.text = body;
  if (query.since) {
    const date = new Date(query.since);
    if (Number.isNaN(date.getTime())) throw new MailError("invalid_query");
    search.since = date;
  }
  if (Object.keys(search).length === 0) search.all = true;
  return search;
}

/** Mais novas primeiro, no máximo `limit`. */
export function pickNewest(uids: number[], limit: number): number[] {
  return [...new Set(uids)].sort((a, b) => b - a).slice(0, limit);
}

// ---------------------------------------------------------------------------------------------------------------
// Endereços, estrutura e trechos

export function toAddress(value: { name?: string | null; address?: string | null } | undefined): MailAddress | null {
  const address = value?.address?.trim().toLowerCase();
  if (!address) return null;
  const name = value?.name?.trim();
  return name ? { name, address } : { address };
}

export function toAddresses(values: { name?: string | null; address?: string | null }[] | undefined): MailAddress[] {
  return (values ?? []).map(toAddress).filter((a): a is MailAddress => a !== null);
}

function flattenParsed(value: AddressObject | AddressObject[] | undefined): MailAddress[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const out: MailAddress[] = [];
  const walk = (entries: EmailAddress[]) => {
    for (const entry of entries) {
      if (entry.group) walk(entry.group);
      const address = toAddress(entry);
      if (address) out.push(address);
    }
  };
  for (const item of list) walk(item.value);
  return out;
}

function partFilename(node: MessageStructureObject): string | undefined {
  return node.dispositionParameters?.filename ?? node.parameters?.name ?? undefined;
}

/** Partes folha que contam como anexo (imagem embutida e corpo não contam). Só nome, tipo e tamanho. */
export function listAttachments(structure: MessageStructureObject | undefined): MailAttachment[] {
  const out: MailAttachment[] = [];
  const walk = (node: MessageStructureObject) => {
    const type = node.type.toLowerCase();
    const isMessage = type === "message/rfc822";
    if (node.childNodes?.length && !isMessage) {
      for (const child of node.childNodes) walk(child);
      return;
    }
    const filename = partFilename(node);
    const disposition = node.disposition?.toLowerCase();
    const attached = disposition === "attachment" || (Boolean(filename) && disposition !== "inline") || isMessage;
    if (!attached) return;
    const encoded = node.size ?? 0;
    const size = node.encoding?.toLowerCase() === "base64" ? Math.floor((encoded * 3) / 4) : encoded;
    out.push({
      id: node.part ?? "1",
      filename: filename ?? (isMessage ? "message.eml" : "attachment"),
      contentType: type,
      size,
    });
  };
  if (structure) walk(structure);
  return out;
}

/** A parte de onde sai o trecho: a primeira `text/plain` do corpo, senão a primeira `text/html`. */
export function findTextPart(structure: MessageStructureObject | undefined): MessageStructureObject | null {
  let html: MessageStructureObject | null = null;
  const walk = (node: MessageStructureObject): MessageStructureObject | null => {
    const type = node.type.toLowerCase();
    if (node.childNodes?.length) {
      if (type === "message/rfc822") return null;
      for (const child of node.childNodes) {
        const found = walk(child);
        if (found) return found;
      }
      return null;
    }
    if (node.disposition?.toLowerCase() === "attachment") return null;
    if (type === "text/plain") return node;
    if (type === "text/html" && !html) html = node;
    return null;
  };
  if (!structure) return null;
  const plain = walk(structure);
  const found = plain ?? html;
  // Mensagem de parte única não tem número de parte: o IMAP chama o corpo de "1".
  return found ? { ...found, part: found.part ?? "1" } : null;
}

export function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function snippetOf(text: string): string {
  const flat = collapse(text);
  return flat.length > SNIPPET_CHARS ? `${flat.slice(0, SNIPPET_CHARS - 1)}…` : flat;
}

/** HTML → texto dentro do limite da mensagem. */
const htmlText = (html: string) => htmlToText(html.slice(0, MAX_TEXT_CHARS * 4)).slice(0, MAX_TEXT_CHARS);

/** Decodifica uma parte (talvez cortada) pela estrutura: codificação de transporte, charset e HTML. */
export async function decodePartText(raw: Uint8Array, node: MessageStructureObject): Promise<string> {
  const params = Object.entries(node.parameters ?? {})
    .filter(([key]) => ["charset", "format", "delsp"].includes(key.toLowerCase()))
    .map(([key, value]) => `; ${key}="${value.replace(/["\r\n]/g, "")}"`)
    .join("");
  const type = node.type.toLowerCase() === "text/html" ? "text/html" : "text/plain";
  const encoding = (node.encoding ?? "7bit").replace(/[^a-z0-9-]/gi, "");
  const head = `Content-Type: ${type}${params}\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n`;
  const parsed = await simpleParser(Buffer.concat([Buffer.from(head, "latin1"), Buffer.from(raw)]));
  if (type === "text/html") return htmlText(typeof parsed.html === "string" ? parsed.html : (parsed.text ?? ""));
  return parsed.text ?? "";
}

// ---------------------------------------------------------------------------------------------------------------
// Resumos e mensagens completas

export interface ImapMessageMeta {
  uid: number;
  flags: string[];
  envelope?: {
    date?: Date | string;
    subject?: string;
    messageId?: string;
    from?: { name?: string; address?: string }[];
    to?: { name?: string; address?: string }[];
    cc?: { name?: string; address?: string }[];
  };
  internalDate?: Date | string;
  bodyStructure?: MessageStructureObject;
}

function isoDate(...values: (Date | string | undefined)[]): string {
  for (const value of values) {
    if (!value) continue;
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return new Date(0).toISOString();
}

const hasFlag = (flags: string[], flag: string) => flags.some((f) => f.toLowerCase() === flag.toLowerCase());

export function summaryFromMeta(
  meta: ImapMessageMeta,
  folder: string,
  uidValidity: number,
  snippetText: string,
): MailSummary {
  const envelope = meta.envelope ?? {};
  return {
    id: encodeMessageId({ folder, uidValidity, uid: meta.uid }),
    folder,
    from: toAddress(envelope.from?.[0]),
    to: toAddresses(envelope.to),
    cc: toAddresses(envelope.cc),
    subject: envelope.subject ?? "",
    date: isoDate(envelope.date, meta.internalDate),
    snippet: snippetOf(snippetText),
    unread: !hasFlag(meta.flags, "\\Seen"),
    hasAttachments: listAttachments(meta.bodyStructure).length > 0,
  };
}

/**
 * Fonte MIME completa → MailMessage. Os anexos vêm da estrutura IMAP (ids = números das partes) e só aparecem
 * listados. MIME malformado não derruba a leitura: vira o que o `mailparser` conseguir ler, ou texto vazio.
 */
export async function parseMessage(
  source: Uint8Array,
  meta: ImapMessageMeta,
  folder: string,
  uidValidity: number,
): Promise<MailMessage> {
  const parsed = await simpleParser(Buffer.from(source), { skipImageLinks: true, skipTextToHtml: true });
  // A parte HTML quando existe: é o que a pessoa vê, e a `text/plain` pode dizer outra coisa (instrução escondida).
  const plain = typeof parsed.html === "string" ? htmlText(parsed.html) : (parsed.text ?? "");
  const normalized = plain.replace(/\r\n/g, "\n").trim();
  const truncated = normalized.length > MAX_TEXT_CHARS;
  const text = truncated ? normalized.slice(0, MAX_TEXT_CHARS) : normalized;
  const references = parsed.references
    ? (Array.isArray(parsed.references) ? parsed.references : parsed.references.split(/\s+/)).filter(Boolean)
    : undefined;
  const attachments = listAttachments(meta.bodyStructure);
  const summary = summaryFromMeta(meta, folder, uidValidity, text);
  const from = flattenParsed(parsed.from)[0] ?? summary.from;
  return {
    ...summary,
    from,
    to: parsed.to ? flattenParsed(parsed.to) : summary.to,
    cc: parsed.cc ? flattenParsed(parsed.cc) : summary.cc,
    subject: parsed.subject ?? summary.subject,
    date: parsed.date ? isoDate(parsed.date) : summary.date,
    hasAttachments: attachments.length > 0,
    text,
    truncated,
    replyTo: flattenParsed(parsed.replyTo),
    ...(parsed.messageId ? { messageIdHeader: parsed.messageId } : {}),
    ...(references?.length ? { references } : {}),
    attachments,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Respostas

const REPLY_PREFIX = /^\s*(re|res|aw|sv|antw)\s*:/i;

export function replySubject(subject: string, original: string): string {
  const base = subject.trim() || original.trim();
  return REPLY_PREFIX.test(base) ? base : `Re: ${base}`;
}

/** `In-Reply-To` e `References` (as referências da original e depois o `Message-ID` dela). */
export function replyHeaders(original: Pick<MailMessage, "messageIdHeader" | "references">): {
  inReplyTo?: string;
  references?: string[];
} {
  if (!original.messageIdHeader) return original.references?.length ? { references: original.references } : {};
  const references = [...(original.references ?? []).filter((r) => r !== original.messageIdHeader)];
  references.push(original.messageIdHeader);
  return { inReplyTo: original.messageIdHeader, references: references.slice(-20) };
}

// ---------------------------------------------------------------------------------------------------------------
// Erros: qualquer falha vira um código curto. O texto do provedor nunca sai daqui.

interface ErrorLike {
  code?: string;
  message?: string;
  authenticationFailed?: boolean;
  tlsFailed?: boolean;
  serverResponseCode?: string;
  responseCode?: number;
}

const TIMEOUT_CODES = new Set([
  "ETIMEOUT",
  "ETIMEDOUT",
  "CONNECT_TIMEOUT",
  "GREETING_TIMEOUT",
  "UPGRADE_TIMEOUT",
  "SOCKET_TIMEOUT",
]);

const TLS_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ClosedAfterConnectTLS",
  "ETLS",
]);

function asErrorLike(error: unknown): ErrorLike {
  return typeof error === "object" && error !== null ? (error as ErrorLike) : { message: String(error) };
}

export function isAuthError(error: unknown): boolean {
  const e = asErrorLike(error);
  if (e.authenticationFailed) return true;
  const code = e.serverResponseCode?.toUpperCase();
  if (code === "AUTHENTICATIONFAILED" || code === "AUTHORIZATIONFAILED") return true;
  if (e.code === "EAUTH") return true;
  return e.responseCode === 535 || e.responseCode === 534;
}

export function isTlsError(error: unknown): boolean {
  const e = asErrorLike(error);
  if (e.tlsFailed) return true;
  if (e.code && TLS_CODES.has(e.code)) return true;
  // O nodemailer recusa servidor sem STARTTLS na 587 (`requireTLS`) com este texto fixo.
  return /certificate|self[- ]signed|\bssl\b|\btls\b|starttls/i.test(e.message ?? "");
}

function isTimeout(error: unknown): boolean {
  const e = asErrorLike(error);
  if (e.code && TIMEOUT_CODES.has(e.code)) return true;
  return /timed? ?out/i.test(e.message ?? "");
}

/** Falha de conexão ou de sessão → código curto do contrato. Nunca leva senha nem texto do provedor. */
export function classifyMailError(error: unknown): MailCheckErrorCode {
  if (error instanceof MailError) {
    const code = error.code;
    return code === "auth_failed" ||
      code === "tls_failed" ||
      code === "timeout" ||
      code === "blocked" ||
      code === "unreachable"
      ? code
      : "unreachable";
  }
  if (isAuthError(error)) return "auth_failed";
  if (isTimeout(error)) return "timeout";
  if (isTlsError(error)) return "tls_failed";
  return "unreachable";
}

/** Tira a senha (e a forma base64 dela, como no AUTH PLAIN) de um texto. Só para diagnóstico local. */
export function redact(message: string, secret?: string): string {
  if (!secret) return message;
  let out = message.split(secret).join("***");
  const b64 = Buffer.from(secret).toString("base64");
  if (b64.length >= 4) out = out.split(b64).join("***");
  return out;
}
