import { decodeRoutineDraft } from "../../../../packages/contracts/src/bots/routines.ts";
import { type appendAudit, lockAuditChain } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import { schemaIssueDetail } from "../tools/arg-errors.ts";
import type { VerifiedRunScope } from "../tools/gateway.ts";
import { repoTools, sendTools } from "./preapprovals.ts";
import { ROUTINE_EXPECTED, RoutineError, validateDraft } from "./store.ts";

/**
 * O nome que o modelo vê é o do MCP (`email_send`: o runner troca `.` por `_`). Só os nomes do catálogo que aceitam
 * pré-aprovação têm volta; qualquer outro nome segue como veio e é recusado por `validateDraft`.
 */
const PREAPPROVABLE = new Map([...repoTools, ...sendTools].map((tool) => [tool.replaceAll(".", "_"), tool]));

/**
 * Argumentos do modelo → rascunho do contrato. `preapprovals` ausente vale como lista vazia (o inputSchema diz que é
 * opcional). Erro de forma vira `RoutineError` com o campo que falhou, sem ecoar o valor.
 */
export function decodeProposalArgs(args: unknown) {
  const raw =
    typeof args === "object" && args !== null && !Array.isArray(args) && !("preapprovals" in args)
      ? { ...args, preapprovals: [] }
      : args;
  let draft: ReturnType<typeof decodeRoutineDraft>;
  try {
    draft = decodeRoutineDraft(raw);
  } catch (error) {
    const detail = schemaIssueDetail(error);
    const expected = detail?.field.startsWith("preapprovals")
      ? detail.field.endsWith(".tool")
        ? ROUTINE_EXPECTED.tool
        : ROUTINE_EXPECTED.target
      : detail?.field.startsWith("triggerConfig")
        ? "objeto conforme o triggerKind (veja o inputSchema)"
        : undefined;
    throw new RoutineError("invalid_input", detail && { ...detail, ...(expected ? { expected } : {}) });
  }
  return {
    ...draft,
    preapprovals: draft.preapprovals.map((p) => ({ ...p, tool: PREAPPROVABLE.get(p.tool) ?? p.tool })),
  };
}

export async function propose(
  tx: SqlExecutor,
  scope: VerifiedRunScope,
  callId: string,
  args: unknown,
  audit: typeof appendAudit,
) {
  const draft = decodeProposalArgs(args);
  const { workspaceId, botId, projectId, conversationId, runId, sessionId } = scope;
  await lockAuditChain(tx, workspaceId);
  const [turn] = await tx.query(
    `SELECT t.run_id FROM bot_turn t JOIN bot_project bp USING(workspace_id,bot_id,project_id)
 JOIN conversation c ON c.workspace_id=t.workspace_id AND c.bot_id=t.bot_id AND c.project_id=t.project_id AND c.id=t.conversation_id
 WHERE t.workspace_id=$1 AND t.bot_id=$2 AND t.project_id=$3 AND t.conversation_id=$4 AND t.run_id=$5
 AND t.session_id=$6 AND t.state='running' AND bp.removed_at IS NULL FOR SHARE`,
    [workspaceId, botId, projectId, conversationId, runId, sessionId],
  );
  // O gateway já conferiu o turno (`running`, mesma sessão); aqui a releitura sob lock só falha numa corrida.
  if (!turn) throw new RoutineError("not_found");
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
