import type { BotGitPermissions, BotGitPermissionsPatch } from "../../../../packages/contracts/src/bots/git.ts";
import type { SqlExecutor } from "../db/client.ts";

type PermissionRow = Omit<BotGitPermissions, "updatedAt"> & { updatedAt: Date };

// Sem linha de permissões, o bot nasce sem acessos na data de criação.
export async function getGitPermissions(
  sql: SqlExecutor,
  workspaceId: string,
  botId: string,
): Promise<BotGitPermissions | undefined> {
  const [row] = await sql.query<PermissionRow>(
    `SELECT
       COALESCE(p.git_read, false) AS "gitRead", COALESCE(p.git_write, false) AS "gitWrite",
       COALESCE(p.allow_merge, false) AS "allowMerge", COALESCE(p.allow_deploy, false) AS "allowDeploy",
       COALESCE(p.updated_at, b.created_at) AS "updatedAt"
       FROM bot b LEFT JOIN bot_git_permission p ON (p.workspace_id, p.bot_id) = (b.workspace_id, b.id)
       WHERE b.workspace_id = $1 AND b.id = $2`,
    [workspaceId, botId],
  );
  return row && { ...row, updatedAt: row.updatedAt.toISOString() };
}

export async function patchGitPermissions(
  tx: SqlExecutor,
  workspaceId: string,
  botId: string,
  patch: BotGitPermissionsPatch,
) {
  const [bot] = await tx.query("SELECT id FROM bot WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [
    workspaceId,
    botId,
  ]);
  if (!bot) return "not_found";
  const current = await getGitPermissions(tx, workspaceId, botId);
  if (!current) return "not_found";
  const next = { ...current, ...patch };
  if (next.gitWrite && !next.gitRead) return "invalid_input";
  const [row] = await tx.query<{ updated_at: Date }>(
    `INSERT INTO bot_git_permission
       (workspace_id, bot_id, git_read, git_write, allow_merge, allow_deploy)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (workspace_id, bot_id) DO UPDATE SET
       git_read = excluded.git_read, git_write = excluded.git_write,
       allow_merge = excluded.allow_merge, allow_deploy = excluded.allow_deploy, updated_at = now()
       RETURNING updated_at`,
    [workspaceId, botId, next.gitRead, next.gitWrite, next.allowMerge, next.allowDeploy],
  );
  if (!row) throw new Error("bot_git_permission");
  return { ...next, updatedAt: row.updated_at.toISOString() };
}
