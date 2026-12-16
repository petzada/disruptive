import { decodeBoardToolUpdate } from "../../../../packages/contracts/src/bots/board.ts";
import { lockAuditChain } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import type { VerifiedRunScope } from "../tools/gateway.ts";
import { BoardError, BoardStore, requireRepo, uuid } from "./store.ts";

export async function activeBoard(tx: SqlExecutor, scope: VerifiedRunScope) {
  await lockAuditChain(tx, scope.workspaceId);
  const store = await new BoardStore(tx, scope, { type: "bot", id: scope.botId }).open();
  await store.member(scope.botId);
  const [turn] = await tx.query(
    `SELECT t.run_id FROM bot_turn t JOIN bot_session s ON s.id=t.session_id AND
 (s.workspace_id,s.bot_id,s.project_id,s.conversation_id)=(t.workspace_id,t.bot_id,t.project_id,t.conversation_id)
 WHERE t.workspace_id=$1 AND t.project_id=$2 AND t.bot_id=$3 AND t.run_id=$4 AND t.session_id=$5
 AND t.conversation_id=$6 AND t.state='running' FOR SHARE`,
    [...store.ids, scope.botId, scope.runId, scope.sessionId, scope.conversationId],
  );
  if (!turn) throw new BoardError("forbidden");
  return store;
}
export async function boardTool(store: BoardStore, name: string, args: Readonly<Record<string, unknown>>) {
  if (args.projectId !== undefined && args.projectId !== store.scope.projectId) throw new BoardError("forbidden");
  if (name === "issues.list") {
    const { limit = 50, after } = args;
    if (
      Object.keys(args).some((k) => !["projectId", "limit", "after"].includes(k)) ||
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (after !== undefined && typeof after !== "string")
    )
      throw new BoardError("invalid_input");
    const page = await store.list(limit, after);
    return { ...page, tasks: page.tasks.map((t) => ({ ...t, untrusted: !!t.githubRepo })) };
  }
  let input: ReturnType<typeof decodeBoardToolUpdate>;
  try {
    input = decodeBoardToolUpdate(args);
  } catch {
    throw new BoardError("invalid_input");
  }
  const task = await store.update(input.taskId, input);
  return { ...task, untrusted: !!task.githubRepo };
}

// O identificador da mensagem criada por startBot é o da tarefa. A DM pode ter vários turnos.
export async function taskForTurn(tx: SqlExecutor, scope: VerifiedRunScope) {
  const [row] = await tx.query<{ id: string }>(
    `SELECT b.id FROM bot_turn t
 JOIN message m ON (m.workspace_id,m.conversation_id,m.id)=(t.workspace_id,t.conversation_id,t.message_id)
 JOIN board_task b ON (b.workspace_id,b.project_id,b.assigned_bot_id,b.conversation_id,b.id)=
 (t.workspace_id,t.project_id,t.bot_id,t.conversation_id,m.client_message_id)
 WHERE t.workspace_id=$1 AND t.project_id=$2 AND t.bot_id=$3 AND t.run_id=$4 AND t.session_id=$5 AND t.state='running'`,
    [scope.workspaceId, scope.projectId, scope.botId, scope.runId, scope.sessionId],
  );
  return row?.id;
}

export async function prepareTaskPr(store: BoardStore, args: Readonly<Record<string, unknown>>) {
  const { taskId, repo, body = "" } = args;
  if (typeof taskId !== "string" || !uuid.test(taskId) || typeof repo !== "string" || typeof body !== "string")
    throw new BoardError("invalid_input");
  const task = await store.task(taskId);
  if (task.assignedBotId !== store.actor.id || (task.githubRepo && task.githubRepo !== repo.toLowerCase()))
    throw new BoardError("forbidden");
  await requireRepo(store.tx, store.scope, repo.toLowerCase());
  const review = (await store.columns()).find((c) => c.slug === "in_review");
  if (!review) throw new BoardError("conflict");
  const closes = task.githubIssueNumber ? `Closes #${task.githubIssueNumber}` : "";
  return {
    taskId,
    version: task.version,
    columnId: review.id,
    args: {
      ...args,
      body: closes && !body.split("\n").some((line) => line.trim() === closes) ? `${body}\n\n${closes}` : body,
    },
  };
}
