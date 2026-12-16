import type { ProjectRepo } from "../../../../packages/contracts/src/bots/git.ts";
import type {
  BotProject,
  BotProjectBotLink,
  BotProjectCreateRequest,
  BotProjectPatchRequest,
  ProjectMemoryItem,
} from "../../../../packages/contracts/src/bots/projects.ts";
import type { SqlExecutor } from "../db/client.ts";

interface ProjectRow extends Record<string, unknown> {
  id: string;
  name: string;
  description: string;
  context: string;
  personal: boolean;
  archived_at: Date | string | null;
  updated_at: Date | string;
}

interface RepoRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  repo: string;
  default_branch: string | null;
  created_at: Date | string;
}

interface BotLinkRow extends Record<string, unknown> {
  project_id: string;
  bot_id: string;
}

interface MemoryRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  author_bot_id: string | null;
  content: string;
  external: boolean;
  pending: boolean;
  created_at: Date | string;
}

const UNIQUE_VIOLATION = "23505";
const PROJECT_COLUMNS = "id, name, description, context, personal, archived_at, updated_at";
const MEMORY_COLUMNS = "id, project_id, author_bot_id, content, external, pending, created_at";

function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function sqlState(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}

function toRepoView(row: RepoRow): ProjectRepo {
  return {
    id: row.id,
    repo: row.repo,
    ...(row.default_branch === null ? {} : { defaultBranch: row.default_branch }),
    createdAt: toIso(row.created_at),
  };
}

function toMemoryView(row: MemoryRow): ProjectMemoryItem {
  return {
    id: row.id,
    projectId: row.project_id,
    ...(row.author_bot_id === null ? {} : { authorBotId: row.author_bot_id }),
    content: row.content,
    external: row.external,
    pending: row.pending,
    createdAt: toIso(row.created_at),
  };
}

async function hydrateProjects(sql: SqlExecutor, workspaceId: string, rows: ProjectRow[]): Promise<BotProject[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [botRows, repoRows] = await Promise.all([
    sql.query<BotLinkRow>(
      `SELECT project_id, bot_id FROM bot_project
        WHERE workspace_id = $1 AND project_id = ANY($2::uuid[]) AND removed_at IS NULL
        ORDER BY created_at ASC, bot_id ASC`,
      [workspaceId, ids],
    ),
    sql.query<RepoRow>(
      `SELECT id, project_id, repo, default_branch, created_at FROM project_repo
        WHERE workspace_id = $1 AND project_id = ANY($2::uuid[])
        ORDER BY created_at ASC, id ASC`,
      [workspaceId, ids],
    ),
  ]);

  const botsByProject = new Map<string, string[]>();
  for (const row of botRows) {
    const list = botsByProject.get(row.project_id) ?? [];
    list.push(row.bot_id);
    botsByProject.set(row.project_id, list);
  }
  const reposByProject = new Map<string, ProjectRepo[]>();
  for (const row of repoRows) {
    const list = reposByProject.get(row.project_id) ?? [];
    list.push(toRepoView(row));
    reposByProject.set(row.project_id, list);
  }

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    context: row.context,
    personal: row.personal,
    botIds: botsByProject.get(row.id) ?? [],
    repos: reposByProject.get(row.id) ?? [],
    ...(row.archived_at === null ? {} : { archivedAt: toIso(row.archived_at) }),
    updatedAt: toIso(row.updated_at),
  }));
}

export async function listProjects(
  sql: SqlExecutor,
  workspaceId: string,
  includeArchived: boolean,
  limit: number,
  after?: string,
): Promise<{ items: BotProject[]; hasMore: boolean } | "invalid_input"> {
  let cursor: { id: string; name: string; personal: boolean; archived_at: Date | string | null } | undefined;
  if (after !== undefined) {
    [cursor] = await sql.query<{ id: string; name: string; personal: boolean; archived_at: Date | string | null }>(
      "SELECT id, name, personal, archived_at FROM project WHERE workspace_id = $1 AND id = $2",
      [workspaceId, after],
    );
    if (!cursor || (!includeArchived && cursor.archived_at !== null)) return "invalid_input";
  }

  const rows = await sql.query<ProjectRow>(
    `SELECT ${PROJECT_COLUMNS} FROM project
      WHERE workspace_id = $1
        AND ($2::boolean OR archived_at IS NULL)
        AND (
          $3::uuid IS NULL
          OR (personal, lower(name), name, id) > ($4::boolean, lower($5::text), $5::text, $3::uuid)
        )
      ORDER BY personal ASC, lower(name) ASC, name ASC, id ASC
      LIMIT $6`,
    [workspaceId, includeArchived, cursor?.id ?? null, cursor?.personal ?? false, cursor?.name ?? "", limit + 1],
  );
  const hasMore = rows.length > limit;
  const items = await hydrateProjects(sql, workspaceId, hasMore ? rows.slice(0, limit) : rows);
  return { items, hasMore };
}

export async function getProject(
  sql: SqlExecutor,
  workspaceId: string,
  projectId: string,
): Promise<BotProject | undefined> {
  const [row] = await sql.query<ProjectRow>(
    `SELECT ${PROJECT_COLUMNS} FROM project WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, projectId],
  );
  if (!row) return undefined;
  const [project] = await hydrateProjects(sql, workspaceId, [row]);
  return project;
}

export async function createProject(
  tx: SqlExecutor,
  workspaceId: string,
  input: BotProjectCreateRequest,
): Promise<BotProject | "conflict" | "not_found"> {
  const botIds = [...new Set((input.botIds ?? []).map((id) => id.toLowerCase()))];
  if (botIds.length > 0) {
    const existingBots = await tx.query<{ id: string }>(
      "SELECT id FROM bot WHERE workspace_id = $1 AND id = ANY($2::uuid[])",
      [workspaceId, botIds],
    );
    if (existingBots.length !== botIds.length) return "not_found";
  }

  const [row] = await tx.query<ProjectRow>(
    `INSERT INTO project (workspace_id, name, description, context, personal)
     VALUES ($1, $2, $3, $4, false)
     ON CONFLICT ON CONSTRAINT project_workspace_id_name_key DO NOTHING
     RETURNING ${PROJECT_COLUMNS}`,
    [workspaceId, input.name.trim(), input.description ?? "", input.context ?? ""],
  );
  if (!row) return "conflict";

  for (const botId of botIds) {
    await tx.query(
      `INSERT INTO bot_project (workspace_id, bot_id, project_id, removed_at)
       VALUES ($1, $2, $3, NULL)
       ON CONFLICT (workspace_id, bot_id, project_id) DO UPDATE SET removed_at = NULL`,
      [workspaceId, botId, row.id],
    );
  }

  const repos = [...new Set((input.repos ?? []).map((repo) => repo.toLowerCase()))];
  for (const repo of repos) {
    await tx.query(
      "INSERT INTO project_repo (workspace_id, project_id, repo) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [workspaceId, row.id, repo],
    );
  }

  const [hydrated] = await hydrateProjects(tx, workspaceId, [row]);
  if (!hydrated) throw new Error("project_hydrate");
  return hydrated;
}

export async function patchProject(
  tx: SqlExecutor,
  workspaceId: string,
  projectId: string,
  patch: BotProjectPatchRequest,
): Promise<BotProject | "not_found" | "forbidden" | "conflict"> {
  const [existing] = await tx.query<ProjectRow>(
    `SELECT ${PROJECT_COLUMNS} FROM project WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
    [workspaceId, projectId],
  );
  if (!existing) return "not_found";

  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
  if (existing.personal && patch.name !== undefined && nextName !== existing.name) {
    return "forbidden";
  }

  const nextDescription = patch.description ?? existing.description;
  const nextContext = patch.context ?? existing.context;

  let updated: ProjectRow | undefined;
  await tx.exec("SAVEPOINT project_patch_update");
  try {
    [updated] = await tx.query<ProjectRow>(
      `UPDATE project
          SET name = $3,
              description = $4,
              context = $5,
              updated_at = now()
        WHERE workspace_id = $1 AND id = $2
        RETURNING ${PROJECT_COLUMNS}`,
      [workspaceId, projectId, nextName, nextDescription, nextContext],
    );
    await tx.exec("RELEASE SAVEPOINT project_patch_update");
  } catch (error) {
    await tx.exec("ROLLBACK TO SAVEPOINT project_patch_update");
    await tx.exec("RELEASE SAVEPOINT project_patch_update");
    if (sqlState(error) === UNIQUE_VIOLATION) return "conflict";
    throw error;
  }
  if (!updated) return "not_found";
  const [hydrated] = await hydrateProjects(tx, workspaceId, [updated]);
  if (!hydrated) throw new Error("project_hydrate");
  return hydrated;
}

export async function archiveProject(
  tx: SqlExecutor,
  workspaceId: string,
  projectId: string,
): Promise<BotProject | "not_found" | "forbidden"> {
  const [existing] = await tx.query<ProjectRow>(
    `SELECT ${PROJECT_COLUMNS} FROM project WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
    [workspaceId, projectId],
  );
  if (!existing) return "not_found";
  if (existing.personal) return "forbidden";

  const [updated] = await tx.query<ProjectRow>(
    `UPDATE project
        SET archived_at = COALESCE(archived_at, now()),
            updated_at = now()
      WHERE workspace_id = $1 AND id = $2
      RETURNING ${PROJECT_COLUMNS}`,
    [workspaceId, projectId],
  );
  if (!updated) return "not_found";
  const [hydrated] = await hydrateProjects(tx, workspaceId, [updated]);
  if (!hydrated) throw new Error("project_hydrate");
  return hydrated;
}

export async function unarchiveProject(
  tx: SqlExecutor,
  workspaceId: string,
  projectId: string,
): Promise<BotProject | "not_found"> {
  const [existing] = await tx.query<ProjectRow>(
    `SELECT ${PROJECT_COLUMNS} FROM project WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
    [workspaceId, projectId],
  );
  if (!existing) return "not_found";

  const [updated] = await tx.query<ProjectRow>(
    `UPDATE project
        SET archived_at = NULL,
            updated_at = now()
      WHERE workspace_id = $1 AND id = $2
      RETURNING ${PROJECT_COLUMNS}`,
    [workspaceId, projectId],
  );
  if (!updated) return "not_found";
  const [hydrated] = await hydrateProjects(tx, workspaceId, [updated]);
  if (!hydrated) throw new Error("project_hydrate");
  return hydrated;
}

export async function linkBotToProject(
  tx: SqlExecutor,
  workspaceId: string,
  projectId: string,
  botId: string,
): Promise<BotProjectBotLink | "not_found" | "conflict"> {
  const [proj] = await tx.query<{ id: string }>(
    "SELECT id FROM project WHERE workspace_id = $1 AND id = $2 FOR KEY SHARE",
    [workspaceId, projectId],
  );
  if (!proj) return "not_found";

  const [botRow] = await tx.query<{ id: string }>(
    "SELECT id FROM bot WHERE workspace_id = $1 AND id = $2 FOR KEY SHARE",
    [workspaceId, botId],
  );
  if (!botRow) return "not_found";

  const [inserted] = await tx.query<{ bot_id: string }>(
    `INSERT INTO bot_project (workspace_id, bot_id, project_id, removed_at)
     VALUES ($1, $2, $3, NULL)
     ON CONFLICT (workspace_id, bot_id, project_id) DO UPDATE
       SET removed_at = NULL
      WHERE bot_project.removed_at IS NOT NULL
     RETURNING bot_id`,
    [workspaceId, botId, projectId],
  );
  if (!inserted) return "conflict";
  return { projectId, botId };
}

export async function unlinkBotFromProject(
  tx: SqlExecutor,
  workspaceId: string,
  projectId: string,
  botId: string,
): Promise<{ interruptedRunIds: string[] } | "not_found" | "forbidden"> {
  const [proj] = await tx.query<{ id: string; personal: boolean }>(
    "SELECT id, personal FROM project WHERE workspace_id = $1 AND id = $2 FOR KEY SHARE",
    [workspaceId, projectId],
  );
  if (!proj) return "not_found";

  // Serializa alterações de vínculo deste bot para preservar a invariante de Pessoal.
  const [botRow] = await tx.query<{ id: string }>("SELECT id FROM bot WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [
    workspaceId,
    botId,
  ]);
  if (!botRow) return "not_found";

  const links = await tx.query<{ project_id: string }>(
    "SELECT project_id FROM bot_project WHERE workspace_id = $1 AND bot_id = $2 AND removed_at IS NULL",
    [workspaceId, botId],
  );
  if (!links.some((l) => l.project_id === projectId)) return "not_found";

  if (proj.personal && links.length <= 1) return "forbidden";

  // Um bot removido do seu único projeto nomeado permanece automaticamente em Pessoal.
  if (!proj.personal && links.length <= 1) {
    await tx.query(
      `INSERT INTO bot_project (workspace_id, bot_id, project_id, removed_at)
       SELECT $1, $2, id, NULL FROM project WHERE workspace_id = $1 AND personal = true
       ON CONFLICT (workspace_id, bot_id, project_id) DO UPDATE SET removed_at = NULL`,
      [workspaceId, botId],
    );
  }

  const activeTurns = await tx.query<{ run_id: string; state: string }>(
    `SELECT run_id, state FROM bot_turn
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3
        AND state IN ('queued', 'running')
      FOR UPDATE`,
    [workspaceId, botId, projectId],
  );

  // Cancela turnos na fila sem apagar o histórico; turnos em execução são interrompidos pelo coordenador após o commit.
  await tx.query(
    `UPDATE bot_turn
        SET state = 'interrupted', payload = NULL
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3
        AND state = 'queued'`,
    [workspaceId, botId, projectId],
  );

  await tx.query(
    `UPDATE bot_project
        SET removed_at = now()
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND removed_at IS NULL`,
    [workspaceId, botId, projectId],
  );

  return { interruptedRunIds: activeTurns.map((t) => t.run_id) };
}

export async function listProjectMemory(
  sql: SqlExecutor,
  workspaceId: string,
  projectId: string,
  limit: number,
  after?: string,
): Promise<{ items: ProjectMemoryItem[]; hasMore: boolean } | "not_found" | "invalid_input"> {
  const [proj] = await sql.query<{ id: string }>("SELECT id FROM project WHERE workspace_id = $1 AND id = $2", [
    workspaceId,
    projectId,
  ]);
  if (!proj) return "not_found";

  let cursor: { created_at: Date | string; id: string } | undefined;
  if (after !== undefined) {
    [cursor] = await sql.query<{ created_at: Date | string; id: string }>(
      "SELECT created_at, id FROM project_memory WHERE workspace_id = $1 AND project_id = $2 AND id = $3",
      [workspaceId, projectId, after],
    );
    if (!cursor) return "invalid_input";
  }

  const rows =
    cursor === undefined
      ? await sql.query<MemoryRow>(
          `SELECT ${MEMORY_COLUMNS} FROM project_memory
            WHERE workspace_id = $1 AND project_id = $2
            ORDER BY created_at DESC, id DESC
            LIMIT $3`,
          [workspaceId, projectId, limit + 1],
        )
      : await sql.query<MemoryRow>(
          `SELECT ${MEMORY_COLUMNS} FROM project_memory
            WHERE workspace_id = $1 AND project_id = $2 AND (created_at, id) < ($3, $4)
            ORDER BY created_at DESC, id DESC
            LIMIT $5`,
          [workspaceId, projectId, cursor.created_at, cursor.id, limit + 1],
        );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { items: page.map(toMemoryView), hasMore };
}

export async function createProjectMemory(
  tx: SqlExecutor,
  workspaceId: string,
  projectId: string,
  content: string,
): Promise<ProjectMemoryItem | "not_found"> {
  const [proj] = await tx.query<{ id: string }>(
    "SELECT id FROM project WHERE workspace_id = $1 AND id = $2 FOR KEY SHARE",
    [workspaceId, projectId],
  );
  if (!proj) return "not_found";

  const [row] = await tx.query<MemoryRow>(
    `INSERT INTO project_memory (workspace_id, project_id, author_bot_id, content, external)
     VALUES ($1, $2, NULL, $3, false)
     RETURNING ${MEMORY_COLUMNS}`,
    [workspaceId, projectId, content],
  );
  if (!row) throw new Error("project_memory_insert");
  return toMemoryView(row);
}

export async function deleteProjectMemory(
  tx: SqlExecutor,
  workspaceId: string,
  projectId: string,
  memoryId: string,
): Promise<boolean> {
  const [row] = await tx.query<{ id: string }>(
    "DELETE FROM project_memory WHERE workspace_id = $1 AND project_id = $2 AND id = $3 RETURNING id",
    [workspaceId, projectId, memoryId],
  );
  return !!row;
}
