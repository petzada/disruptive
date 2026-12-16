import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** Retenção padrão de logs em arquivo no volume (ADR 0008, spec M2-12). */
export const LOG_RETENTION_DAYS = 14;

const DAY_MS = 86_400_000;
const DEFAULT_LOG_PREFIX = "bots-server";

const FORBIDDEN_FIELD_KEYS = new Set([
  "password",
  "passwd",
  "secret",
  "token",
  "credential",
  "authorization",
  "cookie",
  "apikey",
  "api_key",
  "database_url",
  "databaseurl",
  "masterkey",
  "master_key",
  "privatekey",
  "private_key",
  "text",
  "message",
  "content",
  "prompt",
  "conversation",
  "body",
  "payload",
  "transcript",
  "filepath",
  "file_path",
  "homedir",
  "home_dir",
  "userpath",
  "user_path",
]);

const REDACT_PATTERNS: readonly RegExp[] = [
  /[A-Za-z]:\\Users\\[^\s"'`]+/gi,
  /(?:^|[\s"'`(])\/(?:Users|home)\/[^\s"'`)]+/gi,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
  /postgres(?:ql)?:\/\/\S+/gi,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

function isForbiddenKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (FORBIDDEN_FIELD_KEYS.has(lower)) return true;
  return (
    lower.includes("secret") ||
    lower.includes("password") ||
    lower.includes("token") ||
    lower.includes("credential") ||
    lower.includes("authorization") ||
    lower.includes("cookie")
  );
}

/** Remove caminhos pessoais e padrões de segredo de strings enviadas ao log. */
export function sanitizeLogString(value: string): string {
  let clean = value;
  for (const pattern of REDACT_PATTERNS) {
    clean = clean.replace(pattern, (match) => {
      const lead = /^[\s"'`(]/.test(match) ? match[0] : "";
      return `${lead}[redacted]`;
    });
  }
  return clean;
}

/** Remove campos proibidos (segredos, conversas, caminhos) e sanitiza valores textuais. */
export function sanitizeLogFields(fields: Record<string, string | number>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (isForbiddenKey(key)) continue;
    out[key] = typeof value === "string" ? sanitizeLogString(value) : value;
  }
  return out;
}

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseUtcDayMs(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isNaN(ms) ? null : ms;
}

export interface LogSinkOptions {
  readonly dir: string;
  readonly retentionDays?: number;
  readonly now?: () => Date;
  readonly prefix?: string;
}

/**
 * Grava linhas JSON em arquivos diários (`<prefix>-YYYY-MM-DD.jsonl`) no volume de logs
 * com rotação diária em UTC e retenção configurável (padrão: 14 dias).
 */
export class RotatingJsonLogSink {
  private readonly dir: string;
  private readonly retentionDays: number;
  private readonly now: () => Date;
  private readonly prefix: string;
  private readonly filePattern: RegExp;
  private lastDay: string | null = null;
  private dirReady = false;

  constructor(options: LogSinkOptions) {
    this.dir = options.dir;
    this.retentionDays = options.retentionDays ?? LOG_RETENTION_DAYS;
    if (!Number.isInteger(this.retentionDays) || this.retentionDays < 1) {
      throw new RangeError("retentionDays inválido");
    }
    this.now = options.now ?? (() => new Date());
    this.prefix = options.prefix ?? DEFAULT_LOG_PREFIX;
    const escapedPrefix = this.prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.filePattern = new RegExp(`^${escapedPrefix}-(\\d{4}-\\d{2}-\\d{2})\\.jsonl$`);
  }

  private ensureDir(): void {
    if (this.dirReady) return;
    mkdirSync(this.dir, { recursive: true });
    this.dirReady = true;
  }

  /** Remove arquivos de log com idade maior ou igual a `retentionDays` em relação à data informada. */
  prune(referenceDate: Date = this.now()): string[] {
    this.ensureDir();
    const todayMs = parseUtcDayMs(utcDayKey(referenceDate));
    if (todayMs === null) return [];
    const cutoffMs = todayMs - this.retentionDays * DAY_MS;
    const removed: string[] = [];
    for (const name of readdirSync(this.dir)) {
      const match = this.filePattern.exec(name);
      const day = match?.[1];
      if (day === undefined) continue;
      const fileMs = parseUtcDayMs(day);
      if (fileMs === null || fileMs > cutoffMs) continue;
      try {
        unlinkSync(join(this.dir, name));
        removed.push(name);
      } catch {
        // Arquivo já removido concorrentemente ou sem permissão: segue sem derrubar o processo.
      }
    }
    return removed;
  }

  write(line: string, at: Date = this.now()): void {
    this.ensureDir();
    const day = utcDayKey(at);
    if (day !== this.lastDay) {
      this.lastDay = day;
      this.prune(at);
    }
    appendFileSync(join(this.dir, `${this.prefix}-${day}.jsonl`), `${line}\n`, "utf8");
  }
}

let activeSink: RotatingJsonLogSink | null = null;
let activeClock: () => Date = () => new Date();

/** Configura o destino de arquivo JSON rotacionado para `log(...)`. Passe `null` para desativar. */
export function configureLogSink(options: LogSinkOptions | null): RotatingJsonLogSink | null {
  if (options === null) {
    activeSink = null;
    activeClock = () => new Date();
    return null;
  }
  activeClock = options.now ?? (() => new Date());
  activeSink = new RotatingJsonLogSink(options);
  try {
    activeSink.prune(activeClock());
  } catch {
    // Falha ao preparar o volume de logs não derruba o servidor; stdout continua ativo.
  }
  return activeSink;
}

/** Log estruturado em JSON no stdout e no volume (quando configurado). Nunca grava conversas, caminhos pessoais ou segredos. */
export function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, string | number> = {}): void {
  const at = activeClock();
  const safeFields = sanitizeLogFields(fields);
  const line = JSON.stringify({ at: at.toISOString(), level, msg: sanitizeLogString(msg), ...safeFields });
  if (level === "error") console.error(line);
  else console.log(line);
  if (activeSink !== null) {
    try {
      activeSink.write(line, at);
    } catch {
      // Falha de disco no volume de logs não pode derrubar o atendimento das requisições.
    }
  }
}

/** Extrai só o SQLSTATE ou o código de sistema de um erro, sem a mensagem. */
export function errorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") return err.code;
  if (err instanceof Error) return err.name;
  return "unknown";
}

const TRANSIENT = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
]);

/** Erros de conexão ou de banco ainda subindo (classe 08 e 57P03), que valem nova tentativa. */
export function isTransient(err: unknown): boolean {
  const code = errorCode(err);
  return TRANSIENT.has(code) || code.startsWith("08") || code === "57P03";
}
