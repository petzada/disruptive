import { decodeProjectRepoCreateRequest, type ProjectRepo } from "../../../../packages/contracts/src/bots/git.ts";
import type { SqlExecutor } from "../db/client.ts";

type RepoRow = { id: string; repo: string; default_branch: string | null; created_at: Date };
function view(row: RepoRow): ProjectRepo {
  return {
    id: row.id,
    repo: row.repo,
    ...(row.default_branch === null ? {} : { defaultBranch: row.default_branch }),
    createdAt: row.created_at.toISOString(),
  };
}

export async function listProjectRepos(
  sql: SqlExecutor,
  workspaceId: string,
  projectId: string,
  limit: number,
  after?: string,
) {
  const [project] = await sql.query("SELECT id FROM project WHERE workspace_id = $1 AND id = $2", [
    workspaceId,
    projectId,
  ]);
  if (!project) return "not_found";
  if (after) {
    const [cursor] = await sql.query(
      "SELECT id FROM project_repo WHERE workspace_id = $1 AND project_id = $2 AND id = $3",
      [workspaceId, projectId, after],
    );
    if (!cursor) return "invalid_input";
  }
  const rows = await sql.query<RepoRow>(
    `SELECT id, repo, default_branch, created_at FROM project_repo
       WHERE workspace_id = $1 AND project_id = $2 AND ($3::uuid IS NULL OR (created_at, id) >
       (SELECT created_at, id FROM project_repo WHERE workspace_id = $1 AND project_id = $2 AND id = $3))
       ORDER BY created_at, id LIMIT $4`,
    [workspaceId, projectId, after ?? null, limit + 1],
  );
  return { items: rows.slice(0, limit).map(view), hasMore: rows.length > limit };
}

export async function addProjectRepo(tx: SqlExecutor, workspaceId: string, projectId: string, repo: string) {
  const [project] = await tx.query("SELECT id FROM project WHERE workspace_id = $1 AND id = $2 FOR KEY SHARE", [
    workspaceId,
    projectId,
  ]);
  if (!project) return "not_found";
  const [row] = await tx.query<RepoRow>(
    `INSERT INTO project_repo (workspace_id, project_id, repo) VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, project_id, repo) DO NOTHING RETURNING id, repo, default_branch, created_at`,
    [workspaceId, projectId, repo.toLowerCase()],
  );
  return row ? view(row) : "conflict";
}

export async function deleteProjectRepo(tx: SqlExecutor, workspaceId: string, projectId: string, repoId: string) {
  const [row] = await tx.query(
    "DELETE FROM project_repo WHERE workspace_id = $1 AND project_id = $2 AND id = $3 RETURNING id",
    [workspaceId, projectId, repoId],
  );
  return !!row;
}

/** O proxy só recebe o repositório quando vínculo, projeto e permissões coincidem na mesma consulta. */
export async function authorizedProjectRepo(
  sql: SqlExecutor,
  input: { workspaceId: string; projectId: string; botId: string; repo: string; access: "read" | "write" },
) {
  let repo: string;
  try {
    repo = decodeProjectRepoCreateRequest({ repo: input.repo }).repo.toLowerCase();
  } catch {
    return undefined;
  }
  const [row] = await sql.query<RepoRow>(
    `SELECT r.id, r.repo, r.default_branch, r.created_at FROM project_repo r
       JOIN bot_project bp USING (workspace_id, project_id)
       JOIN bot_git_permission p USING (workspace_id, bot_id)
       WHERE r.workspace_id = $1 AND r.project_id = $2 AND bp.bot_id = $3 AND bp.removed_at IS NULL AND r.repo = $4
       AND p.git_read AND ($5 = 'read' OR p.git_write)`,
    [input.workspaceId, input.projectId, input.botId, repo, input.access],
  );
  return row && view(row);
}
