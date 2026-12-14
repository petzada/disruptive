/** Log estruturado em JSON no stdout. Nunca recebe URLs, segredos ou conteúdo de conversa. */
export function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, string | number> = {}): void {
  const line = JSON.stringify({ at: new Date().toISOString(), level, msg, ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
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
