import { createHash } from "node:crypto";
import type { SqlClient, SqlExecutor } from "../db/client.ts";

/** Nome do cookie (igual ao do contrato). `__Host-` exige Secure, Path=/ e nenhum Domain. */
export const OWNER_SESSION_COOKIE = "__Host-dsr_session";
/** Duração absoluta da sessão web. Ela só administra pareamento e dispositivos. */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface OwnerSession {
  sessionId: string;
  workspaceId: string;
  memberId: string;
}

/** Token opaco de 256 bits em base64url. Só o resumo SHA-256 vai para o banco. */
export function newSessionToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES))).toString("base64url");
}

export function hashToken(token: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(token, "utf8").digest());
}

/** Verdadeiro só para um token no formato emitido; o resto nem chega ao banco. */
export function isWellFormedToken(token: string | undefined): token is string {
  return token !== undefined && TOKEN_PATTERN.test(token);
}

export interface OwnerCredential {
  workspaceId: string;
  memberId: string;
  passwordHash: string;
}

/** Credencial do dono pelo e-mail normalizado. O MVP tem um workspace e um dono. */
export async function findOwnerCredential(sql: SqlExecutor, email: string): Promise<OwnerCredential | undefined> {
  const [row] = await sql.query<{ workspace_id: string; member_id: string; password_hash: string }>(
    `SELECT m.workspace_id, m.id AS member_id, c.password_hash
       FROM member m
       JOIN member_credential c ON c.workspace_id = m.workspace_id AND c.member_id = m.id
      WHERE m.role = 'owner' AND m.email = $1
      LIMIT 1`,
    [email],
  );
  return row && { workspaceId: row.workspace_id, memberId: row.member_id, passwordHash: row.password_hash };
}

/** Abre uma sessão e retorna o token (só existe aqui e no cookie). Aproveita para apagar sessões vencidas. */
export async function createSession(
  client: SqlClient,
  owner: { workspaceId: string; memberId: string },
  ttlMs: number = SESSION_TTL_MS,
): Promise<string> {
  const token = newSessionToken();
  await client.transaction(async (tx) => {
    await tx.query("DELETE FROM web_session WHERE expires_at <= now() OR revoked_at < now() - interval '1 day'");
    await tx.query(
      `INSERT INTO web_session (workspace_id, member_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + ($4::bigint * interval '1 millisecond'))`,
      [owner.workspaceId, owner.memberId, hashToken(token), ttlMs],
    );
  });
  return token;
}

/** Sessão válida (não revogada nem vencida) do dono, ou `undefined`. */
export async function authenticateSession(
  sql: SqlExecutor,
  token: string | undefined,
): Promise<OwnerSession | undefined> {
  if (!isWellFormedToken(token)) return undefined;
  const [row] = await sql.query<{ id: string; workspace_id: string; member_id: string }>(
    `SELECT s.id, s.workspace_id, s.member_id
       FROM web_session s
       JOIN member m ON m.workspace_id = s.workspace_id AND m.id = s.member_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND m.role = 'owner'`,
    [hashToken(token)],
  );
  return row && { sessionId: row.id, workspaceId: row.workspace_id, memberId: row.member_id };
}

/** Revoga a sessão deste token. Retorna se havia uma sessão ativa. */
export async function revokeSession(sql: SqlExecutor, token: string | undefined): Promise<boolean> {
  if (!isWellFormedToken(token)) return false;
  const rows = await sql.query<{ id: string }>(
    "UPDATE web_session SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING id",
    [hashToken(token)],
  );
  return rows.length > 0;
}

/** `Set-Cookie` da sessão. HttpOnly, Secure, SameSite=Strict e prefixo `__Host-`. */
export function sessionCookie(token: string, ttlMs: number = SESSION_TTL_MS): string {
  return `${OWNER_SESSION_COOKIE}=${token}; Path=/; Max-Age=${Math.floor(ttlMs / 1000)}; HttpOnly; Secure; SameSite=Strict`;
}

/** `Set-Cookie` que apaga a sessão no navegador. */
export function clearedSessionCookie(): string {
  return `${OWNER_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}

/** Valor do cookie da sessão no cabeçalho `Cookie`, sem decodificar (o token já é base64url). */
export function readSessionCookie(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === OWNER_SESSION_COOKIE) return part.slice(eq + 1).trim();
  }
  return undefined;
}
