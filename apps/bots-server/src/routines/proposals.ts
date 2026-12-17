import { decodeRoutineDraft } from "../../../../packages/contracts/src/bots/routines.ts";
import { type appendAudit, lockAuditChain } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import type { VerifiedRunScope } from "../tools/gateway.ts";
import { RoutineError, validateDraft } from "./store.ts";

export async function propose(
  tx: SqlExecutor,
  scope: VerifiedRunScope,
  callId: string,
  args: unknown,
  audit: typeof appendAudit,
) {
  let draft: ReturnType<typeof decodeRoutineDraft>;
  try {
    draft = decodeRoutineDraft(args);
  } catch {
    throw new RoutineError();
  }
  const { workspaceId, botId, projectId, conversationId, runId, sessionId } = scope;
  await lockAuditChain(tx, workspaceId);
  const [turn] = await tx.query(
    `SELECT t.run_id FROM bot_turn t JOIN bot_project bp USING(workspace_id,bot_id,project_id)
 JOIN conversation c ON c.workspace_id=t.workspace_id AND c.bot_id=t.bot_id AND c.project_id=t.project_id AND c.id=t.conversation_id
 WHERE t.workspace_id=$1 AND t.bot_id=$2 AND t.project_id=$3 AND t.conversation_id=$4 AND t.run_id=$5
 AND t.session_id=$6 AND t.state='running' AND bp.removed_at IS NULL FOR SHARE`,
    [workspaceId, botId, projectId, conversationId, runId, sessionId],
  );
  if (!turn) throw new RoutineError();
  await validateDraft(tx, workspaceId, projectId, draft, botId);
  const params = [workspaceId, botId, projectId, conversationId, runId, callId, JSON.stringify(draft)];
  const [row] = await tx.query<{ id: string }>(
    `INSERT INTO routine_proposal(workspace_id,bot_id,project_id,conversation_id,run_id,call_id,draft)
 VALUES($1,$2,$3,$4,$5,$6,$7::text::jsonb) ON CONFLICT DO NOTHING RETURNING id`,
    params,
  );
  const [existing] = row
    ? [row]
    : await tx.query<{ id: string }>(
        `SELECT id FROM routine_proposal WHERE workspace_id=$1 AND run_id=$2 AND call_id=$3 AND draft=$4::text::jsonb`,
        [workspaceId, runId, callId, JSON.stringify(draft)],
      );
  if (!existing) throw new RoutineError("conflict");
  const record = await audit(tx, {
    workspaceId,
    botId,
    actor: { type: "bot", id: botId },
    action: row ? "routine.proposed" : "routine.proposal_replayed",
    target: `proposal:${existing.id}`,
    purpose: "routine",
    result: "succeeded",
  });
  return { id: existing.id, audit: record };
}
