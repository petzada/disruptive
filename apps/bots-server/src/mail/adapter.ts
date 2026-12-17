/**
 * Adaptador IMAP/SMTP das contas de e-mail (spec M4-02 [4.2.1] e §Regras de segurança 1 a 3; issue #286).
 *
 * `imapflow` para IMAP, `nodemailer` para SMTP e `mailparser` para MIME. Portado do agentes.chat
 * (`packages/adapters/src/imap.ts`, desktop-v0.9.12; ver THIRD_PARTY_NOTICES.md), sem Composio, pastas por papel,
 * mover, marcar, arquivar, apagar, rascunho no servidor nem telemetria.
 *
 * - **TLS sempre, com certificado verificado.** IMAP só na 993 com TLS implícito; SMTP na 465 (TLS implícito) ou na
 *   587 com STARTTLS obrigatório (`requireTLS`): servidor que não oferece STARTTLS é recusado. TLS 1.2 ou mais novo.
 * - **Saída protegida.** Antes de qualquer conexão, cada host é resolvido e recusado se qualquer endereço for privado,
 *   loopback, tailnet, link-local ou metadata (mesma regra de `net/guarded-fetch.ts`). A conexão vai para o endereço
 *   conferido, nunca para o nome de novo, com o nome só no SNI e na verificação do certificado. Com
 *   `EGRESS_SERVER_PROXY`, ela sai por `CONNECT <endereço>:<porta>` no `egress-server`, que confere o destino outra vez.
 * - **Leitura sem efeito.** `ImapSession` só abre pasta com `EXAMINE` e só busca com `BODY.PEEK`: não existe `SELECT`,
 *   `STORE`, `MOVE` nem `EXPUNGE` aqui, então um erro do chamador não marca nada como lido nem muda a caixa.
 * - **Senha fora de tudo.** A senha só passa para o cliente IMAP/SMTP na hora de conectar. Erros viram códigos curtos
 *   (`auth_failed`, `tls_failed`, `unreachable`, `timeout`, `blocked`); nenhum texto do provedor sai daqui, e os
 *   clientes rodam com log desligado.
 */
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { ConnectionOptions } from "node:tls";
import { ImapFlow, type SearchObject } from "imapflow";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import type { MailCheckErrorCode, MailSmtpPort } from "../../../../packages/contracts/src/bots/mail.ts";
import { checkTarget, type DnsResolve, parsePublicUrl } from "../net/guarded-fetch.ts";
import {
  classifyMailError,
  decodePartText,
  findTextPart,
  type ImapMessageMeta,
  MailError,
  type MailMessage,
  type MailQuery,
  type MailSummary,
  parseMessage,
  parseMessageId,
  pickNewest,
  queryToSearch,
  replyHeaders,
  replySubject,
  searchLimit,
  summaryFromMeta,
} from "./parse.ts";

export const IMAP_PORT = 993;
/** Prazo padrão de conexão, saudação e de cada etapa do teste. */
export const DEFAULT_MAIL_TIMEOUT_MS = 15_000;
const SNIPPET_BYTES = 4096;

// ---------------------------------------------------------------------------------------------------------------
// Clientes IMAP e SMTP atrás de interfaces pequenas (simulados nos testes).

export interface ImapMailboxStatus {
  path: string;
  uidValidity: number;
  uidNext: number;
  exists: number;
  /** O que o servidor confirmou (`[READ-ONLY]` depois do `EXAMINE`). */
  readOnly: boolean;
}

/** Uma conexão IMAP só de leitura: toda pasta abre com `EXAMINE` e toda busca é `BODY.PEEK`. */
export interface ImapSession {
  list(): Promise<{ path: string; name: string }[]>;
  /** `EXAMINE`: abre a pasta só para leitura. */
  examine(path: string): Promise<ImapMailboxStatus>;
  /** `UID SEARCH` na pasta aberta. */
  search(criteria: SearchObject): Promise<number[]>;
  /** Flags, envelope, estrutura e data interna (`UID FETCH`, sem corpo). */
  fetchMeta(uids: number[]): Promise<ImapMessageMeta[]>;
  /** Os primeiros `maxBytes` de uma parte por mensagem (`BODY.PEEK[parte]<0.max>`). */
  fetchPart(uids: number[], part: string, maxBytes: number): Promise<Map<number, Uint8Array>>;
  /** A mensagem inteira (`BODY.PEEK[]`). */
  fetchSource(uid: number): Promise<Uint8Array | null>;
  logout(): Promise<void>;
}

export interface SmtpClient {
  /** Conecta, negocia TLS, autentica e sai (`QUIT`). */
  verify(): Promise<void>;
  send(envelope: { from: string; to: string[] }, raw: Uint8Array): Promise<void>;
  close(): void;
}

/** Destino já conferido: `address` é o endereço resolvido; `host`, o nome para SNI e certificado. */
export interface MailConnectConfig {
  host: string;
  address: string;
  port: number;
  username: string;
  password: string;
  timeoutMs: number;
  /** Proxy de saída (`http://egress-server:3128`). Ausente: conexão direta ao endereço conferido. */
  proxy?: string;
  /** Só testes: certificado extra confiável (servidor simulado). Produção usa só as raízes do sistema. */
  ca?: string;
}

function tlsOptions(config: Pick<MailConnectConfig, "host" | "ca">): ConnectionOptions {
  return {
    rejectUnauthorized: true,
    minVersion: "TLSv1.2",
    ...(isIP(config.host) ? {} : { servername: config.host }),
    ...(config.ca ? { ca: config.ca } : {}),
  };
}

/** Sessão IMAP real sobre o `imapflow`, sempre com TLS implícito na 993. */
export async function connectImapFlow(config: MailConnectConfig): Promise<ImapSession> {
  const client = new ImapFlow({
    host: config.address,
    port: config.port,
    secure: true,
    ...(isIP(config.host) ? {} : { servername: config.host }),
    auth: { user: config.username, pass: config.password },
    tls: tlsOptions(config),
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: config.timeoutMs,
    greetingTimeout: config.timeoutMs,
    socketTimeout: Math.max(config.timeoutMs * 4, 60_000),
    ...(config.proxy ? { proxy: config.proxy } : {}),
  });
  // Erros de socket também chegam como evento; sem ouvinte, derrubariam o processo.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (error) {
    client.close();
    throw error;
  }
  const range = (uids: number[]) => uids.join(",");
  return {
    async list() {
      const rows = await client.list();
      return rows.map((r) => ({ path: r.path, name: r.name }));
    },
    async examine(path) {
      const box = await client.mailboxOpen(path, { readOnly: true });
      return {
        path: box.path,
        uidValidity: Number(box.uidValidity),
        uidNext: box.uidNext,
        exists: box.exists,
        readOnly: Boolean(box.readOnly),
      };
    },
    async search(criteria) {
      const result = await client.search(criteria, { uid: true });
      return Array.isArray(result) ? result : [];
    },
    async fetchMeta(uids) {
      if (!uids.length) return [];
      const rows = await client.fetchAll(
        range(uids),
        { uid: true, flags: true, envelope: true, bodyStructure: true, internalDate: true },
        { uid: true },
      );
      return rows.map((r) => ({
        uid: r.uid,
        flags: [...(r.flags ?? [])],
        ...(r.envelope ? { envelope: r.envelope as NonNullable<ImapMessageMeta["envelope"]> } : {}),
        ...(r.internalDate ? { internalDate: r.internalDate } : {}),
        ...(r.bodyStructure ? { bodyStructure: r.bodyStructure } : {}),
      }));
    },
    async fetchPart(uids, part, maxBytes) {
      const out = new Map<number, Uint8Array>();
      if (!uids.length) return out;
      const rows = await client.fetchAll(
        range(uids),
        { uid: true, bodyParts: [{ key: part, maxLength: maxBytes }] },
        { uid: true },
      );
      for (const r of rows) {
        const body = r.bodyParts?.get(part) ?? r.bodyParts?.values().next().value;
        if (body) out.set(r.uid, body);
      }
      return out;
    },
    async fetchSource(uid) {
      const row = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      return row ? (row.source ?? null) : null;
    },
    async logout() {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    },
  };
}

/** SMTP real sobre o `nodemailer`: 465 com TLS implícito; 587 com STARTTLS obrigatório. */
export function createNodemailerSmtp(config: MailConnectConfig): SmtpClient {
  const implicit = config.port === 465;
  const transport = nodemailer.createTransport({
    host: config.address,
    port: config.port,
    secure: implicit,
    requireTLS: !implicit,
    ...(isIP(config.host) ? {} : { servername: config.host }),
    auth: { user: config.username, pass: config.password },
    tls: tlsOptions(config),
    connectionTimeout: config.timeoutMs,
    greetingTimeout: config.timeoutMs,
    socketTimeout: Math.max(config.timeoutMs * 4, 60_000),
    logger: false,
    debug: false,
    ...(config.proxy ? { proxy: config.proxy } : {}),
  });
  return {
    async verify() {
      await transport.verify();
    },
    async send(envelope, raw) {
      await transport.sendMail({ envelope, raw: Buffer.from(raw) });
    },
    close() {
      transport.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Hosts

/**
 * Forma do host de uma conta (sem DNS): nome público ou IP público, em minúsculas, sem ponto final. Recusa
 * `localhost`, nomes internos (`*.local`, `*.internal`, nomes de um rótulo só…) e IP privado, da tailnet ou de
 * metadata. Devolve `null` quando recusado.
 */
export function normalizeMailHost(raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/\.$/, "");
  if (host === "" || host.length > 253 || /[/@?#\s]/.test(host)) return null;
  const literal = isIP(host.replace(/^\[|\]$/g, ""));
  const authority = literal === 6 ? `[${host.replace(/^\[|\]$/g, "")}]` : host;
  const parsed = parsePublicUrl(`https://${authority}:${IMAP_PORT}`, new Set([IMAP_PORT]));
  return parsed.ok ? parsed.host : null;
}

export type HostCheck = { ok: true; host: string; address: string } | { ok: false; code: "blocked" | "unreachable" };

/** Resolve o host e recusa se qualquer endereço for interno (mesma regra da saída protegida). */
export async function resolveMailHost(
  host: string,
  port: number,
  options: { resolve?: DnsResolve; timeoutMs?: number } = {},
): Promise<HostCheck> {
  const normalized = normalizeMailHost(host);
  if (!normalized) return { ok: false, code: "blocked" };
  const authority = isIP(normalized) === 6 ? `[${normalized}]` : normalized;
  const target = await checkTarget(`https://${authority}:${port}`, {
    allowedPorts: new Set([port]),
    ...(options.resolve ? { resolve: options.resolve } : {}),
    ...(options.timeoutMs !== undefined ? { resolveTimeoutMs: options.timeoutMs } : {}),
  });
  if (!target.ok) return { ok: false, code: target.reason === "unreachable" ? "unreachable" : "blocked" };
  return { ok: true, host: normalized, address: target.address };
}

// ---------------------------------------------------------------------------------------------------------------
// Adaptador

export interface MailAdapterOptions {
  /** Proxy de saída do servidor (`EGRESS_SERVER_PROXY`). */
  proxy?: string;
  resolve?: DnsResolve;
  /** Prazo de cada etapa (resolver, IMAP, SMTP). Padrão: 15 s. */
  timeoutMs?: number;
  /** Só testes: certificado extra confiável. */
  ca?: string;
  /** Testes: troca a conexão IMAP real. */
  connectImap?: (config: MailConnectConfig) => Promise<ImapSession>;
  /** Testes: troca o transporte SMTP real. */
  createSmtp?: (config: MailConnectConfig) => SmtpClient;
}

/** O que o adaptador precisa para falar com uma conta. A senha vem do Vault, aberta só na hora. */
export interface MailCredentials {
  imapHost: string;
  smtpHost: string;
  smtpPort: MailSmtpPort;
  username: string;
  password: string;
}

export type MailCheckResult = { ok: true } | { ok: false; code: MailCheckErrorCode };

export type MailChecker = (account: MailCredentials) => Promise<MailCheckResult>;

class StepTimeout extends Error {
  constructor() {
    super("timeout");
    this.name = "StepTimeout";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StepTimeout()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const classify = (error: unknown): MailCheckErrorCode =>
  error instanceof StepTimeout ? "timeout" : classifyMailError(error);

function connectConfig(
  options: MailAdapterOptions,
  target: { host: string; address: string },
  port: number,
  account: Pick<MailCredentials, "username" | "password">,
): MailConnectConfig {
  return {
    host: target.host,
    address: target.address,
    port,
    username: account.username,
    password: account.password,
    timeoutMs: options.timeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS,
    ...(options.proxy ? { proxy: options.proxy } : {}),
    ...(options.ca ? { ca: options.ca } : {}),
  };
}

/** Abre a sessão IMAP dentro do prazo; uma conexão que chega depois do prazo é fechada. */
async function openImap(
  options: MailAdapterOptions,
  account: MailCredentials,
): Promise<{ ok: true; session: ImapSession } | { ok: false; code: MailCheckErrorCode }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS;
  const target = await resolveMailHost(account.imapHost, IMAP_PORT, {
    ...(options.resolve ? { resolve: options.resolve } : {}),
    timeoutMs,
  });
  if (!target.ok) return target;
  const pending = (options.connectImap ?? connectImapFlow)(connectConfig(options, target, IMAP_PORT, account));
  try {
    return { ok: true, session: await withTimeout(pending, timeoutMs) };
  } catch (error) {
    void pending.then((late) => late.logout()).catch(() => {});
    return { ok: false, code: classify(error) };
  }
}

/**
 * Teste de conexão: confere e resolve os dois hosts, entra no IMAP (login e `EXAMINE INBOX`) e no SMTP (TLS e
 * `AUTH`, sem enviar nada). Devolve só o código da primeira falha.
 */
export function createMailChecker(options: MailAdapterOptions = {}): MailChecker {
  const createSmtp = options.createSmtp ?? createNodemailerSmtp;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS;
  return async (account) => {
    const smtpTarget = await resolveMailHost(account.smtpHost, account.smtpPort, {
      ...(options.resolve ? { resolve: options.resolve } : {}),
      timeoutMs,
    });
    if (!smtpTarget.ok) return smtpTarget;

    const imap = await openImap(options, account);
    if (!imap.ok) return imap;
    try {
      await withTimeout(imap.session.examine("INBOX"), timeoutMs);
    } catch (error) {
      return { ok: false, code: classify(error) };
    } finally {
      await imap.session.logout().catch(() => {});
    }

    let smtp: SmtpClient | undefined;
    try {
      smtp = createSmtp(connectConfig(options, smtpTarget, account.smtpPort, account));
      await withTimeout(smtp.verify(), timeoutMs);
    } catch (error) {
      return { ok: false, code: classify(error) };
    } finally {
      smtp?.close();
    }
    return { ok: true };
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Leitura (usada pelas ferramentas `email.search` e `email.read` da [4.2.2])

export interface MailReader {
  search(query: MailQuery): Promise<MailSummary[]>;
  read(id: string): Promise<MailMessage>;
  close(): Promise<void>;
}

/** Resumos destes UIDs (peek), com trechos da primeira parte de texto de cada um. */
async function summarize(session: ImapSession, status: ImapMailboxStatus, uids: number[]): Promise<MailSummary[]> {
  return (await summarizeWithMeta(session, status, uids)).map((item) => item.summary);
}

/** Como {@link summarize}, mais novas primeiro, com o `Message-ID` do envelope de cada uma. */
async function summarizeWithMeta(
  session: ImapSession,
  status: ImapMailboxStatus,
  uids: number[],
): Promise<{ uid: number; summary: MailSummary; messageIdHeader?: string }[]> {
  if (!uids.length) return [];
  const metas = await session.fetchMeta(uids);
  const byPart = new Map<string, number[]>();
  const nodes = new Map<number, ReturnType<typeof findTextPart>>();
  for (const meta of metas) {
    const node = findTextPart(meta.bodyStructure);
    nodes.set(meta.uid, node);
    if (!node?.part) continue;
    byPart.set(node.part, [...(byPart.get(node.part) ?? []), meta.uid]);
  }
  const snippets = new Map<number, string>();
  for (const [part, partUids] of byPart) {
    const raw = await session.fetchPart(partUids, part, SNIPPET_BYTES);
    for (const uid of partUids) {
      const bytes = raw.get(uid);
      const node = nodes.get(uid);
      if (!bytes || !node) continue;
      snippets.set(uid, await decodePartText(bytes, node).catch(() => ""));
    }
  }
  return [...metas]
    .sort((a, b) => b.uid - a.uid)
    .map((meta) => ({
      uid: meta.uid,
      summary: summaryFromMeta(meta, status.path, status.uidValidity, snippets.get(meta.uid) ?? ""),
      ...(meta.envelope?.messageId ? { messageIdHeader: meta.envelope.messageId } : {}),
    }));
}

/**
 * Abre a caixa de uma conta só para leitura. As chamadas rodam uma de cada vez na mesma conexão; qualquer falha vira
 * `MailError` com código curto.
 */
export async function openMailReader(account: MailCredentials, options: MailAdapterOptions = {}): Promise<MailReader> {
  const opened = await openImap(options, account);
  if (!opened.ok) throw new MailError(opened.code);
  const session = opened.session;
  let chain: Promise<unknown> = Promise.resolve();
  let closed = false;
  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(async () => {
      if (closed) throw new MailError("unreachable");
      try {
        return await fn();
      } catch (error) {
        if (error instanceof MailError) throw error;
        throw new MailError(classifyMailError(error));
      }
    });
    chain = next.catch(() => {});
    return next;
  };
  return {
    search: (query) =>
      run(async () => {
        const criteria = queryToSearch(query);
        const status = await session.examine(query.folder ?? "INBOX");
        const uids = pickNewest(await session.search(criteria), searchLimit(query.limit));
        return summarize(session, status, uids);
      }),
    read: (id) =>
      run(async () => {
        const ref = parseMessageId(id);
        const status = await session.examine(ref.folder);
        if (status.uidValidity !== ref.uidValidity) throw new MailError("message_gone");
        const [meta] = await session.fetchMeta([ref.uid]);
        if (!meta) throw new MailError("message_gone");
        const source = await session.fetchSource(ref.uid);
        if (!source) throw new MailError("message_gone");
        return parseMessage(source, meta, status.path, status.uidValidity);
      }),
    async close() {
      await chain;
      closed = true;
      await session.logout().catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Polling do gatilho de rotina `email` ([4.2.2]). Portado do agentes.chat (`packages/adapters/src/imap.ts`
// `newMessages` e `imap-parse.ts` `planPoll`, desktop-v0.9.12), só com `EXAMINE` e peek.

export interface MailPollState {
  uidValidity: number;
  lastUid: number;
}

export interface PolledMessage {
  uid: number;
  summary: MailSummary;
  /** `Message-ID` do envelope, para deduplicar entre pastas e reenvios. */
  messageIdHeader?: string;
}

export interface MailPollResult {
  /** Mais antigas primeiro. */
  messages: PolledMessage[];
  state: MailPollState;
  /** Primeira leitura ou `UIDVALIDITY` trocado: o marco recomeça do fim da pasta, sem disparar pelo que já existia. */
  reset: boolean;
}

/**
 * O que buscar a partir do estado salvo. Sem estado ou com `UIDVALIDITY` trocado, nada: o marco vai para o fim da
 * pasta (só mensagens novas daqui em diante disparam a rotina).
 */
export function planPoll(
  state: MailPollState | null,
  mailbox: { uidValidity: number; uidNext: number },
): { fetchFrom: number | null; state: MailPollState; reset: boolean } {
  if (!state || state.uidValidity !== mailbox.uidValidity)
    return {
      fetchFrom: null,
      state: { lastUid: Math.max(0, mailbox.uidNext - 1), uidValidity: mailbox.uidValidity },
      reset: true,
    };
  if (mailbox.uidNext > 0 && mailbox.uidNext - 1 <= state.lastUid) return { fetchFrom: null, state, reset: false };
  return { fetchFrom: state.lastUid + 1, state, reset: false };
}

/**
 * Mensagens novas de uma pasta desde o estado salvo, as mais antigas primeiro, no máximo `limit` (padrão 50). O estado
 * devolvido avança até a última buscada; o resto fica para a próxima leitura.
 */
export async function pollNewMessages(
  account: MailCredentials,
  folder: string,
  state: MailPollState | null,
  options: MailAdapterOptions & { limit?: number } = {},
): Promise<MailPollResult> {
  const opened = await openImap(options, account);
  if (!opened.ok) throw new MailError(opened.code);
  const session = opened.session;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS;
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  try {
    const status = await withTimeout(session.examine(folder), timeoutMs);
    const plan = planPoll(state, status);
    if (plan.fetchFrom === null) return { messages: [], state: plan.state, reset: plan.reset };
    const from = plan.fetchFrom;
    const found = await withTimeout(session.search({ uid: `${from}:*` }), timeoutMs);
    const uids = [...new Set(found)]
      .filter((uid) => uid >= from)
      .sort((a, b) => a - b)
      .slice(0, limit);
    if (!uids.length) return { messages: [], state: plan.state, reset: false };
    const items = await withTimeout(summarizeWithMeta(session, status, uids), timeoutMs);
    return {
      messages: items.sort((a, b) => a.uid - b.uid),
      state: { lastUid: uids[uids.length - 1] ?? plan.state.lastUid, uidValidity: status.uidValidity },
      reset: false,
    };
  } catch (error) {
    if (error instanceof MailError) throw error;
    throw new MailError(classify(error));
  } finally {
    await session.logout().catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Envio ([4.2.2]). A composição MIME vem do agentes.chat (`packages/adapters/src/imap.ts` `compose`, desktop-v0.9.12),
// sem cópia, cópia oculta, encaminhamento, anexo nem cópia na pasta de enviados (a caixa só é aberta com `EXAMINE`).

export interface OutgoingMail {
  from: string;
  to: string[];
  subject: string;
  text: string;
  /** Id de `email.search` (`pasta:uidValidity:uid`) ou `Message-ID` (`<id@host>`) da mensagem respondida. */
  inReplyTo?: string;
}

/**
 * Falha de envio com o código curto e se o servidor, com certeza, não aceitou a mensagem. `sent: "no"`: pode voltar
 * para a fila. `sent: "unknown"` (prazo ou conexão caída no meio da conversa SMTP): nunca é repetido sozinho.
 */
export class MailSendError extends Error {
  constructor(
    readonly code: MailCheckErrorCode | "rejected" | "deferred" | "uncertain",
    readonly sent: "no" | "unknown",
  ) {
    super(code);
    this.name = "MailSendError";
  }
}

interface SmtpErrorLike {
  code?: string;
  command?: string;
  responseCode?: number;
}

const NOT_CONNECTED = new Set(["ECONNECTION", "ECONNREFUSED", "ENOTFOUND", "EDNS", "EHOSTUNREACH", "ENETUNREACH"]);

/** Classifica uma falha do SMTP: o servidor respondeu com erro (não aceitou) ou a conversa caiu (incerto). */
export function classifySendError(error: unknown): MailSendError {
  if (error instanceof MailSendError) return error;
  if (error instanceof StepTimeout) return new MailSendError("uncertain", "unknown");
  const e = (typeof error === "object" && error !== null ? error : {}) as SmtpErrorLike;
  const code = classifyMailError(error);
  if (code === "auth_failed" || code === "tls_failed" || code === "blocked") return new MailSendError(code, "no");
  if (typeof e.responseCode === "number" && e.responseCode >= 400 && e.responseCode < 600)
    return new MailSendError(e.responseCode >= 500 ? "rejected" : "deferred", "no");
  if ((e.code && NOT_CONNECTED.has(e.code)) || e.command === "CONN") return new MailSendError("unreachable", "no");
  return new MailSendError("uncertain", "unknown");
}

/** Monta a mensagem (MIME) sem cópia oculta. Responder põe `In-Reply-To`, `References` e `Re:` no assunto. */
export async function composeMail(
  mail: Omit<OutgoingMail, "inReplyTo">,
  reply?: { inReplyTo?: string; references?: string[]; subject?: string },
): Promise<Uint8Array> {
  const domain = mail.from.slice(mail.from.lastIndexOf("@") + 1) || "localhost";
  const node = new MailComposer({
    from: mail.from,
    to: mail.to,
    subject: reply?.subject ?? mail.subject,
    text: mail.text,
    date: new Date(),
    messageId: `<${randomUUID()}@${domain}>`,
    ...(reply?.inReplyTo ? { inReplyTo: reply.inReplyTo } : {}),
    ...(reply?.references?.length ? { references: reply.references } : {}),
  }).compile();
  node.keepBcc = false;
  return new Uint8Array(await node.build());
}

/** Cabeçalhos de resposta: um `Message-ID` vale como está; um id de mensagem é lido (peek) para achar o original. */
async function replyFor(
  account: MailCredentials,
  mail: OutgoingMail,
  options: MailAdapterOptions,
): Promise<{ inReplyTo?: string; references?: string[]; subject?: string } | undefined> {
  if (!mail.inReplyTo) return undefined;
  if (mail.inReplyTo.startsWith("<"))
    return { inReplyTo: mail.inReplyTo, references: [mail.inReplyTo], subject: replySubject(mail.subject, "") };
  // Sem o original (apagado, pasta recriada, IMAP fora), a resposta sai sem os cabeçalhos de conversa.
  try {
    const reader = await openMailReader(account, options);
    try {
      const original = await reader.read(mail.inReplyTo);
      return { ...replyHeaders(original), subject: replySubject(mail.subject, original.subject) };
    } finally {
      await reader.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Envia uma mensagem pela conta: confere e resolve o host SMTP (saída protegida), monta o MIME e entrega ao servidor
 * dentro do prazo. Qualquer falha vira {@link MailSendError}; nada do provedor nem a senha sai daqui.
 */
export async function sendMail(
  account: MailCredentials,
  mail: OutgoingMail,
  options: MailAdapterOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS;
  const target = await resolveMailHost(account.smtpHost, account.smtpPort, {
    ...(options.resolve ? { resolve: options.resolve } : {}),
    timeoutMs,
  });
  if (!target.ok) throw new MailSendError(target.code, "no");
  const reply = await replyFor(account, mail, options);
  const raw = await composeMail(mail, reply);
  let smtp: SmtpClient | undefined;
  try {
    smtp = (options.createSmtp ?? createNodemailerSmtp)(connectConfig(options, target, account.smtpPort, account));
    // O prazo do envio cobre a conversa inteira; estourado, o resultado é incerto.
    await withTimeout(smtp.send({ from: mail.from, to: mail.to }, raw), timeoutMs * 4);
  } catch (error) {
    throw classifySendError(error);
  } finally {
    smtp?.close();
  }
}
