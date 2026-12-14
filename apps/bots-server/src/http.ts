import type { Context } from "hono";

/** Códigos de erro da versão 1 (`docs/contracts/bots-rpc.md`). A UI traduz o código. */
export type ErrorCode =
  | "invalid_input"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "expired"
  | "rate_limited"
  | "unavailable";

export const ERROR_STATUS = {
  invalid_input: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  expired: 410,
  rate_limited: 429,
  unavailable: 503,
} as const satisfies Record<ErrorCode, number>;

/** Variáveis do servidor Bun que chegam a cada requisição (`app.fetch(req, env)`). */
export interface ServerBindings {
  /** Endereço de quem abriu a conexão TCP. Nunca vem de cabeçalho. */
  remoteAddress?: string | undefined;
}

/** Corpo `{error:{code, requestId, retryAfterMs?}}`, sem stack, valor rejeitado ou texto interno. */
export function errorBody(code: ErrorCode, retryAfterMs?: number) {
  const error: { code: ErrorCode; requestId: string; retryAfterMs?: number } = {
    code,
    requestId: crypto.randomUUID(),
  };
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
  return { error };
}

export function fail(c: Context, code: ErrorCode, retryAfterMs?: number): Response {
  if (retryAfterMs !== undefined) c.header("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  return c.json(errorBody(code, retryAfterMs), ERROR_STATUS[code]);
}
