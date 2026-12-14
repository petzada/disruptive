import { createHash } from "node:crypto";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { SqlClient } from "../db/client.ts";
import { fail, type ServerBindings } from "../http.ts";
import { log } from "../log.ts";
import { AttemptLimiter, type LimitRule } from "./limiter.ts";
import { isAllowedOrigin } from "./origin.ts";
import { isAcceptablePassword, normalizeEmail, type PasswordHasher } from "./password.ts";
import {
  authenticateSession,
  clearedSessionCookie,
  createSession,
  findOwnerCredential,
  type OwnerSession,
  readSessionCookie,
  revokeSession,
  SESSION_TTL_MS,
  sessionCookie,
} from "./session.ts";

/** Limites do login: por conta (e-mail normalizado, exista ou não) e por endereço de origem da conexão. */
export const DEFAULT_LOGIN_LIMITS = {
  account: { max: 5, windowMs: 15 * 60 * 1000 },
  source: { max: 20, windowMs: 15 * 60 * 1000 },
} as const satisfies Record<"account" | "source", LimitRule>;

const MAX_BODY_BYTES = 4096;

export interface AuthDeps {
  client: SqlClient;
  hasher: PasswordHasher;
  /** Origem HTTPS exata da web do dono. Sem ela, toda operação web é recusada com 403. */
  webOrigin: string | undefined;
  limiter?: AttemptLimiter;
  limits?: Record<"account" | "source", LimitRule>;
  sessionTtlMs?: number;
}

export type AuthEnv = { Bindings: ServerBindings; Variables: { ownerSession: OwnerSession } };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Exige sessão web válida do dono e, em métodos que alteram estado, a origem configurada. Para as rotas de
 * pareamento e dispositivos (#159). Coloca a sessão em `c.var.ownerSession`.
 */
export function requireOwnerSession(deps: Pick<AuthDeps, "client" | "webOrigin">): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method) && !isAllowedOrigin(c.req.raw.headers, deps.webOrigin)) {
      return fail(c, "forbidden");
    }
    const session = await authenticateSession(deps.client, readSessionCookie(c.req.header("cookie")));
    if (session === undefined) return fail(c, "unauthenticated");
    c.set("ownerSession", session);
    await next();
  };
}

/**
 * Lê o corpo em UTF-8 contando os bytes enquanto chegam, inclusive sem `Content-Length` (streaming). Passou de
 * `max`, cancela a leitura e retorna `null` sem guardar o resto. UTF-8 inválido também vira `null`.
 */
export async function readBodyLimited(req: Request, max: number): Promise<string | null> {
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Lê `{email, password}` e nada além disso. Qualquer outra forma vira `null`, sem detalhe do motivo. */
async function readLoginBody(c: Context): Promise<{ email: string; password: string } | null> {
  const type = c.req.header("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) return null;
  const declared = c.req.header("content-length");
  if (declared !== undefined && !(/^\d+$/.test(declared) && Number(declared) <= MAX_BODY_BYTES)) return null;
  const text = await readBodyLimited(c.req.raw, MAX_BODY_BYTES);
  if (text === null) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes("email") || !keys.includes("password")) return null;
  const { email, password } = body as Record<string, unknown>;
  const normalized = normalizeEmail(email);
  if (normalized === null || !isAcceptablePassword(password)) return null;
  return { email: normalized, password };
}

const accountKey = (email: string) => `account:${createHash("sha256").update(email).digest("base64url")}`;

/** `POST /api/v1/session` (login) e `DELETE /api/v1/session` (logout). Não existe rota de cadastro. */
export function createAuthRoutes(deps: AuthDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  const limiter = deps.limiter ?? new AttemptLimiter();
  const limits = deps.limits ?? DEFAULT_LOGIN_LIMITS;
  const ttlMs = deps.sessionTtlMs ?? SESSION_TTL_MS;
  // Hash de uma senha aleatória, para conta inexistente custar o mesmo que senha errada.
  let decoy: Promise<string> | undefined;
  const decoyHash = () => {
    decoy ??= deps.hasher.hash(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"));
    return decoy;
  };
  decoyHash().catch(() => {});

  routes.post("/session", async (c) => {
    if (!isAllowedOrigin(c.req.raw.headers, deps.webOrigin)) {
      log("warn", "login recusado", { reason: "origin" });
      return fail(c, "forbidden");
    }
    const input = await readLoginBody(c);
    if (input === null) return fail(c, "invalid_input");

    const account = accountKey(input.email);
    const reservation = limiter.take([
      [`source:${c.env?.remoteAddress ?? "unknown"}`, limits.source],
      [account, limits.account],
    ]);
    if (!reservation.ok) {
      log("warn", "login recusado", { reason: "rate_limited" });
      return fail(c, "rate_limited", reservation.retryAfterMs);
    }

    const credential = await findOwnerCredential(deps.client, input.email);
    const valid = await deps.hasher.verify(input.password, credential?.passwordHash ?? (await decoyHash()));
    if (credential === undefined || !valid) {
      log("warn", "login recusado", { reason: "credentials" });
      return fail(c, "unauthenticated");
    }

    reservation.release();
    limiter.reset(account);
    const token = await createSession(deps.client, credential, ttlMs);
    log("info", "sessão do dono aberta");
    c.header("Set-Cookie", sessionCookie(token, ttlMs));
    return c.json({ memberId: credential.memberId }, 201);
  });

  routes.delete("/session", async (c) => {
    if (!isAllowedOrigin(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    if (await revokeSession(deps.client, readSessionCookie(c.req.header("cookie")))) {
      log("info", "sessão do dono encerrada");
    }
    c.header("Set-Cookie", clearedSessionCookie());
    return c.body(null, 204);
  });

  return routes;
}
