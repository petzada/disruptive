import type {
  BoardColumn,
  BoardColumnCreate,
  BoardColumnPatch,
  BoardIssue,
  BoardTask,
  BoardTaskCreate,
  BoardTaskPatch,
} from "../../../../packages/contracts/src/bots/board.ts";
import { type AuditActor, appendAudit } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import type { ErrorCode } from "../http.ts";

export class BoardError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
  }
}
export type Scope = { workspaceId: string; projectId: string };
const columnFields = 'id,project_id AS "projectId",slug,name,position,is_done AS "isDone"';
const taskFields = `id,project_id AS "projectId",column_id AS "columnId",title,description,position,
 assigned_bot_id AS "assignedBotId",conversation_id AS "conversationId",github_repo AS "githubRepo",
 github_issue_number AS "githubIssueNumber",github_issue_url AS "githubIssueUrl",
 github_pr_number AS "githubPrNumber",github_pr_url AS "githubPrUrl",version,
 created_at AS "createdAt",updated_at AS "updatedAt"`;
type TaskRow = Omit<BoardTask, "createdAt" | "updatedAt"> & { createdAt: Date; updatedAt: Date };
function view(t: TaskRow | undefined): BoardTask {
  if (!t) throw new BoardError("not_found");
  return { ...t, createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString() };
}
export async function requireRepo(tx: SqlExecutor, s: Scope, repo: string) {
  const [allowed] = await tx.query(
    `SELECT r.id FROM project_repo r JOIN project p ON p.workspace_id=r.workspace_id AND p.id=r.project_id
 WHERE r.workspace_id=$1 AND r.project_id=$2 AND r.repo=$3 AND p.archived_at IS NULL FOR SHARE`,
    [s.workspaceId, s.projectId, repo],
  );
  if (!allowed) throw new BoardError("forbidden");
}

export class BoardStore {
  readonly ids;
  constructor(
    readonly tx: SqlExecutor,
    readonly scope: Scope,
    readonly actor: AuditActor,
  ) {
    this.ids = [scope.workspaceId, scope.projectId];
  }
  async open() {
    const [project] = await this.tx.query(
      "SELECT id FROM project WHERE workspace_id=$1 AND id=$2 AND archived_at IS NULL FOR UPDATE",
      this.ids,
    );
    if (!project) throw new BoardError("not_found");
    await this.tx.query(
      `INSERT INTO board_column(workspace_id,project_id,slug,name,position,is_done)
 SELECT $1,$2,* FROM (VALUES ('todo','A fazer',0,false),('in_progress','Em andamento',1,false),
 ('in_review','Em revisão',2,false),('done','Feito',3,true)) AS defaults
 WHERE NOT EXISTS(SELECT 1 FROM board_column WHERE workspace_id=$1 AND project_id=$2)
 ON CONFLICT DO NOTHING`,
      this.ids,
    );
    return this;
  }
  async columns() {
    return this.tx.query<BoardColumn>(
      `SELECT ${columnFields} FROM board_column WHERE workspace_id=$1 AND project_id=$2 ORDER BY position,id`,
      this.ids,
    );
  }
  async list(limit: number, after?: string) {
    let cursor: BoardTask | undefined;
    if (after !== undefined) {
      if (!/^[\w-]{1,128}$/.test(after)) throw new BoardError("invalid_input");
      const [prefix, project, id, ...rest] = Buffer.from(after, "base64url").toString().split(":");
      if (prefix !== "b1" || project !== this.scope.projectId || !id || !uuid.test(id) || rest.length)
        throw new BoardError("invalid_input");
      cursor = await this.task(id);
    }
    const tasks = (
      await this.tx.query<TaskRow>(
        `SELECT ${taskFields} FROM board_task WHERE workspace_id=$1 AND project_id=$2
 AND ($3::uuid IS NULL OR (column_id,position,id)>($3,$4,$5)) ORDER BY column_id,position,id LIMIT $6`,
        [...this.ids, cursor?.columnId ?? null, cursor?.position ?? null, cursor?.id ?? null, limit + 1],
      )
    ).map(view);
    const more = tasks.length > limit;
    if (more) tasks.pop();
    return {
      columns: await this.columns(),
      tasks,
      nextCursor: more
        ? Buffer.from(["b1", this.scope.projectId, tasks.at(-1)?.id].join(":")).toString("base64url")
        : null,
    };
  }
  async task(id: string) {
    const [row] = await this.tx.query<TaskRow>(
      `SELECT ${taskFields} FROM board_task WHERE workspace_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE`,
      [...this.ids, id],
    );
    return view(row);
  }
  async member(botId: string) {
    const [member] = await this.tx.query(
      "SELECT bot_id FROM bot_project WHERE workspace_id=$1 AND project_id=$2 AND bot_id=$3 AND removed_at IS NULL FOR SHARE",
      [...this.ids, botId],
    );
    if (!member) throw new BoardError("forbidden");
  }
  private async change(kind: "task" | "column", id: string, actions: string[], botId: string | null = null) {
    const { workspaceId, projectId } = this.scope;
    for (const action of actions)
      await appendAudit(this.tx, {
        workspaceId,
        actor: this.actor,
        botId,
        action: `board.${kind}.${action}`,
        target: `board_${kind}:${id}`,
        purpose: "board",
        result: "succeeded",
      });
    await appendEvent(this.tx, workspaceId, "board.changed", {
      projectId,
      [kind === "task" ? "taskId" : "columnId"]: id,
    });
  }
  async column(input: typeof BoardColumnCreate.Type | typeof BoardColumnPatch.Type, id?: string) {
    const columns = await this.columns();
    const old = columns.find((c) => c.id === id);
    if (id && !old) throw new BoardError("not_found");
    const slug = "slug" in input ? input.slug : old?.slug;
    if (columns.some((c) => c.slug === slug && c.id !== id)) throw new BoardError("conflict");
    const others = columns.filter((c) => c.id !== id);
    const position = Math.min(input.position ?? old?.position ?? others.length, others.length);
    for (const [i, c] of others.entries()) {
      const next = i >= position ? i + 1 : i;
      if (c.position !== next)
        await this.tx.query("UPDATE board_column SET position=$4 WHERE workspace_id=$1 AND project_id=$2 AND id=$3", [
          ...this.ids,
          c.id,
          next,
        ]);
    }
    const values = [...this.ids, input.name?.trim() ?? old?.name, position, input.isDone ?? old?.isDone ?? false];
    const [row] = old
      ? await this.tx.query<BoardColumn>(
          `UPDATE board_column SET name=$3,position=$4,is_done=$5 WHERE workspace_id=$1 AND project_id=$2 AND id=$6 RETURNING ${columnFields}`,
          [...values, id],
        )
      : await this.tx.query<BoardColumn>(
          `INSERT INTO board_column(workspace_id,project_id,name,position,is_done,slug) VALUES($1,$2,$3,$4,$5,$6) RETURNING ${columnFields}`,
          [...values, slug],
        );
    if (!row) throw new BoardError("not_found");
    await this.change("column", row.id, [old ? "updated" : "created"]);
    return row;
  }
  async removeColumn(id: string) {
    const [used] = await this.tx.query(
      "SELECT 1 FROM board_task WHERE workspace_id=$1 AND project_id=$2 AND column_id=$3 LIMIT 1",
      [...this.ids, id],
    );
    if (used) throw new BoardError("conflict");
    const [row] = await this.tx.query(
      "DELETE FROM board_column WHERE workspace_id=$1 AND project_id=$2 AND id=$3 RETURNING id",
      [...this.ids, id],
    );
    if (!row) throw new BoardError("not_found");
    await this.change("column", id, ["deleted"]);
  }
  async create(input: typeof BoardTaskCreate.Type, issue?: BoardIssue) {
    const columns = await this.columns();
    const column = input.startBot
      ? columns.find((c) => c.slug === "in_progress")
      : input.columnId
        ? columns.find((c) => c.id === input.columnId?.toLowerCase())
        : (columns.find((c) => c.slug === "todo") ?? columns[0]);
    if (!column) throw new BoardError("invalid_input");
    const bot = input.assignedBotId ?? null;
    if (bot) await this.member(bot);
    if (issue) await requireRepo(this.tx, this.scope, issue.repo);
    let conversationId = null;
    if (bot && input.startBot) {
      const [dm] = await this.tx.query<{ id: string }>(
        `INSERT INTO conversation(workspace_id,project_id,bot_id) VALUES($1,$2,$3)
 ON CONFLICT ON CONSTRAINT conversation_dm_scope_key DO UPDATE SET updated_at=now() RETURNING id`,
        [...this.ids, bot],
      );
      if (!dm) throw new BoardError("conflict");
      conversationId = dm.id;
    }
    const [row] = await this.tx.query<TaskRow>(
      `INSERT INTO board_task(workspace_id,project_id,column_id,title,description,assigned_bot_id,conversation_id,github_repo,github_issue_number,github_issue_url,position)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,(SELECT coalesce(max(position)+1,0) FROM board_task WHERE workspace_id=$1 AND project_id=$2 AND column_id=$3))
 ON CONFLICT DO NOTHING RETURNING ${taskFields}`,
      [
        ...this.ids,
        column.id,
        input.title?.trim() ?? issue?.title,
        input.description ?? "",
        bot,
        conversationId,
        issue?.repo ?? null,
        issue?.number ?? null,
        issue?.url ?? null,
      ],
    );
    if (!row) throw new BoardError("conflict");
    await this.change("task", row.id, ["created", ...(bot ? ["assigned"] : []), ...(issue ? ["linked"] : [])], bot);
    return view(row);
  }
  async update(id: string, input: typeof BoardTaskPatch.Type & { note?: string }) {
    const old = await this.task(id);
    if (this.actor.type === "bot" && old.assignedBotId !== this.actor.id) throw new BoardError("forbidden");
    if (old.version !== input.version) throw new BoardError("conflict");
    const bot = input.assignedBotId === undefined ? old.assignedBotId : (input.assignedBotId?.toLowerCase() ?? null);
    if (bot) await this.member(bot);
    const column = input.columnId?.toLowerCase() ?? old.columnId;
    if (!(await this.columns()).some((c) => c.id === column)) throw new BoardError("invalid_input");
    const description = input.note
      ? [old.description, input.note].filter(Boolean).join("\n")
      : (input.description ?? old.description);
    if (description.length > 16000) throw new BoardError("invalid_input");
    let number = old.githubPrNumber,
      url = old.githubPrUrl;
    if (input.githubPrUrl || input.githubPrNumber) {
      const match = input.githubPrUrl?.match(
        /^https:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d{0,9})$/i,
      );
      const repo = old.githubRepo ?? match?.[1]?.toLowerCase();
      number = input.githubPrNumber ?? Number(match?.[2]);
      if (!repo || !Number.isInteger(number) || number > 2147483647) throw new BoardError("invalid_input");
      url = `https://github.com/${repo}/pull/${number}`;
      if (input.githubPrUrl && input.githubPrUrl.toLowerCase() !== url) throw new BoardError("invalid_input");
      await requireRepo(this.tx, this.scope, repo);
    }
    const moved = column !== old.columnId || input.position !== undefined;
    let position = old.position;
    if (moved) {
      const siblings = await this.tx.query<{ id: string; position: number }>(
        "SELECT id,position FROM board_task WHERE workspace_id=$1 AND project_id=$2 AND column_id=$3 AND id<>$4 ORDER BY position,id",
        [...this.ids, column, id],
      );
      position = Math.min(input.position ?? siblings.length, siblings.length);
      for (const [i, sibling] of siblings.entries()) {
        const next = i >= position ? i + 1 : i;
        if (sibling.position !== next)
          await this.tx.query(
            "UPDATE board_task SET position=$4,version=version+1,updated_at=now() WHERE workspace_id=$1 AND project_id=$2 AND id=$3",
            [...this.ids, sibling.id, next],
          );
      }
    }
    const [row] = await this.tx.query<TaskRow>(
      `UPDATE board_task SET title=$4,description=$5,column_id=$6,position=$7,assigned_bot_id=$8,
 conversation_id=CASE WHEN assigned_bot_id IS DISTINCT FROM $8 THEN NULL ELSE conversation_id END,
 github_pr_number=$9,github_pr_url=$10,version=version+1,updated_at=now()
 WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND version=$11 RETURNING ${taskFields}`,
      [
        ...this.ids,
        id,
        input.title?.trim() ?? old.title,
        description,
        column,
        position,
        bot,
        number,
        url,
        input.version,
      ],
    );
    if (!row) throw new BoardError("conflict");
    await this.change(
      "task",
      id,
      [moved ? "moved" : "updated", ...(bot !== old.assignedBotId ? ["assigned"] : [])],
      bot,
    );
    return view(row);
  }
  async removeTask(id: string) {
    const task = await this.task(id);
    await this.tx.query("DELETE FROM board_task WHERE workspace_id=$1 AND project_id=$2 AND id=$3", [...this.ids, id]);
    await this.change("task", id, ["deleted"], task.assignedBotId);
  }
}
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
