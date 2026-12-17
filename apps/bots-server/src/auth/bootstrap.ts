import { appendAudit } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { newPasswordProblem, normalizeEmail, type PasswordHasher } from "./password.ts";

export const DEFAULT_WORKSPACE_NAME = "Meu workspace";
export const PERSONAL_PROJECT_NAME = "Pessoal";

/** Chave fixa do advisory lock do bootstrap: duas execuções ao mesmo tempo nunca criam dois donos. */
const BOOTSTRAP_LOCK_KEY = 0x6473_7232;

export type BootstrapResult =
  /** Dono, credencial e Pessoal criados agora (e o workspace, se ainda não existia). */
  | { status: "created"; memberId: string }
  /** Já existe um dono. Nada foi alterado, nem a senha, mesmo com outro e-mail ou outra senha. */
  | { status: "exists" };

export const MULTIPLE_WORKSPACES = "o banco tem mais de um workspace";

export class BootstrapError extends Error {
  override name = "BootstrapError";
}

/**
 * Cria o dono do workspace único, a credencial Argon2id e o projeto Pessoal numa transação só, sob advisory
 * lock. Idempotente: se já há dono, não altera nada. Recusa um banco com mais de um workspace (o MVP tem um
 * só) e nunca cria um segundo dono. O hash é calculado antes da transação, para não segurar o lock.
 */
export async function bootstrapOwner(
  client: SqlClient,
  input: { email: string; password: string },
  hasher: PasswordHasher,
): Promise<BootstrapResult> {
  const email = normalizeEmail(input.email);
  if (email === null) throw new BootstrapError("e-mail inválido");
  const problem = newPasswordProblem(input.password);
  if (problem !== null) throw new BootstrapError(problem);
  const passwordHash = await hasher.hash(input.password);

  return client.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1)", [BOOTSTRAP_LOCK_KEY]);

    // Mais de um workspace é estado inválido no MVP: recusa antes de tudo, mesmo que já exista dono.
    const workspaces = await tx.query<{ id: string }>("SELECT id FROM workspace ORDER BY created_at, id");
    if (workspaces.length > 1) throw new BootstrapError(MULTIPLE_WORKSPACES);

    const [owners] = await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM member WHERE role = 'owner'");
    if ((owners?.n ?? 0) > 0) return { status: "exists" } as const;
    let workspaceId = workspaces[0]?.id;
    if (workspaceId === undefined) {
      const [created] = await tx.query<{ id: string }>("INSERT INTO workspace (name) VALUES ($1) RETURNING id", [
        DEFAULT_WORKSPACE_NAME,
      ]);
      workspaceId = created?.id;
    }
    if (workspaceId === undefined) throw new BootstrapError("não foi possível criar o workspace");

    const [member] = await tx.query<{ id: string }>(
      "INSERT INTO member (workspace_id, email, role) VALUES ($1, $2, 'owner') RETURNING id",
      [workspaceId, email],
    );
    if (member === undefined) throw new BootstrapError("não foi possível criar o dono");
    await tx.query("INSERT INTO member_credential (workspace_id, member_id, password_hash) VALUES ($1, $2, $3)", [
      workspaceId,
      member.id,
      passwordHash,
    ]);
    // O Pessoal pode já existir num workspace criado antes do dono; nesse caso fica como está.
    await tx.query(
      `INSERT INTO project (workspace_id, name, personal)
       SELECT $1, $2, true
       WHERE NOT EXISTS (SELECT 1 FROM project WHERE workspace_id = $1 AND personal)`,
      [workspaceId, PERSONAL_PROJECT_NAME],
    );
    return { status: "created", memberId: member.id } as const;
  });
}

export type ResetResult =
  /** Senha trocada e sessões web do dono encerradas. Dispositivos pareados continuam. */
  | { status: "reset"; memberId: string; sessionsRevoked: number }
  /** Ainda não há dono. Nada foi alterado. */
  | { status: "missing" };

/** Quem aparece na auditoria da redefinição: o comando local, rodado pelo root na VPS. */
export const RESET_AUDIT_ACTOR = "bootstrap-owner";

/**
 * Redefine a senha do dono (#351): troca o hash Argon2id, encerra todas as sessões web do dono (com elas, os
 * códigos de pareamento ainda não usados) e grava `owner.password_reset` na auditoria, sem a senha, tudo numa
 * transação, sob o mesmo advisory lock do bootstrap. Dispositivos pareados (desktop e PWA) continuam: o token deles
 * não depende da senha. O hash é calculado antes da transação.
 */
export async function resetOwnerPassword(
  client: SqlClient,
  input: { password: string },
  hasher: PasswordHasher,
): Promise<ResetResult> {
  const problem = newPasswordProblem(input.password);
  if (problem !== null) throw new BootstrapError(problem);
  const passwordHash = await hasher.hash(input.password);

  return client.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1)", [BOOTSTRAP_LOCK_KEY]);
    const [workspaces] = await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM workspace");
    if ((workspaces?.n ?? 0) > 1) throw new BootstrapError(MULTIPLE_WORKSPACES);
    const owners = await tx.query<{ id: string; workspace_id: string }>(
      "SELECT id, workspace_id FROM member WHERE role = 'owner' ORDER BY created_at, id",
    );
    const owner = owners[0];
    if (owner === undefined) return { status: "missing" } as const;
    if (owners.length > 1) throw new BootstrapError("o banco tem mais de um dono");

    await tx.query(
      `INSERT INTO member_credential (workspace_id, member_id, password_hash) VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, member_id) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
      [owner.workspace_id, owner.id, passwordHash],
    );
    const revoked = await tx.query<{ id: string }>(
      `UPDATE web_session SET revoked_at = now()
        WHERE workspace_id = $1 AND member_id = $2 AND revoked_at IS NULL
        RETURNING id`,
      [owner.workspace_id, owner.id],
    );
    await appendAudit(tx, {
      workspaceId: owner.workspace_id,
      actor: { type: "system", id: RESET_AUDIT_ACTOR },
      action: "owner.password_reset",
      target: `member:${owner.id}`,
      purpose: "owner.password_reset",
      result: "succeeded",
    });
    return { status: "reset", memberId: owner.id, sessionsRevoked: revoked.length } as const;
  });
}
