import { appendAudit } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import type { VaultResolver } from "../vault/resolve.ts";
import type { GitScope } from "./credential.ts";

export interface GitDeps {
  sql: SqlClient;
  vault: Pick<VaultResolver, "resolveForProxy">;
  github: (url: string, init: RequestInit) => Promise<Response>;
  maxPushBytes?: number;
}

export type Run = Pick<GitScope, "botId" | "runId" | "sessionId">;
export async function activeScope(sql: SqlClient, run: Run) {
  const [row] = await sql.query<GitScope>(
    `SELECT t.workspace_id AS "workspaceId", t.project_id AS "projectId", t.bot_id AS "botId",
      t.run_id AS "runId", t.session_id AS "sessionId", COALESCE(p.updated_at::text,'none') AS revision
     FROM bot_turn t
     JOIN bot_project bp ON (bp.workspace_id,bp.bot_id,bp.project_id)=(t.workspace_id,t.bot_id,t.project_id)
       AND bp.removed_at IS NULL
     JOIN bot_session s ON (s.workspace_id,s.id,s.bot_id,s.project_id,s.conversation_id)
       = (t.workspace_id,t.session_id,t.bot_id,t.project_id,t.conversation_id)
     LEFT JOIN bot_git_permission p ON (p.workspace_id,p.bot_id)=(t.workspace_id,t.bot_id)
     WHERE t.bot_id=$1 AND t.run_id=$2 AND t.session_id=$3 AND t.state='running'`,
    [run.botId, run.runId, run.sessionId],
  );
  return row;
}

export async function audit(
  sql: SqlClient,
  scope: Pick<GitScope, "workspaceId" | "botId"> | null,
  action: "git.read" | "git.push" | "git.open_pr" | "git.denied",
  repoId?: string,
) {
  // No MVP há um workspace. Uma credencial inválida não pode escolher a cadeia nem o ator.
  const workspaceId =
    scope?.workspaceId ?? (await sql.query<{ id: string }>("SELECT id FROM workspace ORDER BY id LIMIT 1"))[0]?.id;
  if (!workspaceId) throw new Error("audit unavailable");
  await sql.transaction((tx) =>
    appendAudit(tx, {
      workspaceId,
      actor: scope ? { type: "bot", id: scope.botId } : { type: "system", id: "git_proxy" },
      botId: scope?.botId ?? null,
      action,
      target: repoId ? `repo:${repoId}` : "git",
      purpose: "git_proxy",
      result: action === "git.denied" ? "denied" : "allowed",
    }),
  );
}

export async function master(deps: GitDeps, run: Run & Pick<GitScope, "workspaceId" | "projectId">) {
  const [secret] = await deps.sql.query<{ id: string }>(
    `SELECT s.id FROM vault_secret s WHERE s.workspace_id=$1 AND s.type='github_token'
     AND s.purpose='github_master' AND s.revoked_at IS NULL AND EXISTS
     (SELECT 1 FROM vault_grant g WHERE g.workspace_id=s.workspace_id AND g.secret_id=s.id AND g.purpose=s.purpose
      AND (g.bot_id=$2 OR g.project_id=$3 OR g.all_bots)) ORDER BY s.id LIMIT 1`,
    [run.workspaceId, run.botId, run.projectId],
  );
  if (!secret) return null;
  const token = await deps.vault.resolveForProxy(
    { kind: "bot_run", botId: run.botId, sessionId: run.sessionId, runId: run.runId },
    secret.id,
    "github_master",
  );
  return token?.value || null;
}

export async function api(deps: GitDeps, token: string, path: string, method = "GET", body?: unknown) {
  const response = await deps.github(`https://api.github.com/repos/${path}`, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: { authorization: `Bearer ${token}`, "user-agent": "disruptive", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error("github");
  return response.json() as Promise<unknown>;
}
