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
import { isIP } from "node:net";
import type { ConnectionOptions } from "node:tls";
import { ImapFlow, type SearchObject } from "imapflow";
import nodemailer from "nodemailer";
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
    .map((meta) => summaryFromMeta(meta, status.path, status.uidValidity, snippets.get(meta.uid) ?? ""));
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
