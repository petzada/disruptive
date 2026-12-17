import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { resolveBotSkills } from "../skills/store.ts";
import type { TurnRequest } from "./coordinator.ts";
import { withProjectContext, withSkillIndex } from "./prefix.ts";
import { resolveSession, type SessionScope } from "./store.ts";

const scopeWhere = "workspace_id=$1 AND bot_id=$2 AND project_id=$3 AND conversation_id=$4";
const keys = (s: SessionScope) => [s.workspaceId, s.botId, s.projectId, s.conversationId];

/**
 * Canais (#301): numa conversa de canal, o bot precisa ser membro ativo de um canal não arquivado. Numa DM, nada muda.
 * Trava a linha do membro até o fim da transação, como o vínculo com o projeto.
 */
async function channelMemberActive(tx: SqlExecutor, scope: SessionScope): Promise<boolean> {
  const [conv] = await tx.query<{ kind: string }>("SELECT kind FROM conversation WHERE workspace_id=$1 AND id=$2", [
    scope.workspaceId,
    scope.conversationId,
  ]);
  if (conv?.kind !== "channel") return true;
  const [member] = await tx.query(
    `SELECT 1 FROM channel ch
       JOIN channel_member cm ON cm.workspace_id=ch.workspace_id AND cm.channel_id=ch.id AND cm.project_id=ch.project_id
      WHERE ch.workspace_id=$1 AND ch.conversation_id=$2 AND ch.archived_at IS NULL
        AND cm.bot_id=$3 AND cm.removed_at IS NULL
      FOR SHARE OF cm`,
    [scope.workspaceId, scope.conversationId, scope.botId],
  );
  return member !== undefined;
}

type Entry = {
  run_id: string;
  state: string;
  session_id: string;
};

export async function enqueue(sql: SqlClient, req: TurnRequest, limit: number, canFork: (runId: string) => boolean) {
  return sql.transaction(async (tx) => {
    const scope = keys(req);
    // Serializa a atribuição de posição e a escolha de alvo na conversa.
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [req.conversationId]);
    const [activeLink] = await tx.query(
      `SELECT 1 FROM bot_project
        WHERE workspace_id=$1 AND bot_id=$2 AND project_id=$3 AND removed_at IS NULL
        FOR SHARE`,
      [req.workspaceId, req.botId, req.projectId],
    );
    if (!activeLink || !(await channelMemberActive(tx, req))) return { error: "bot_not_in_project" as const };
    const [existing] = await tx.query<Entry>(
      `SELECT run_id,state,session_id FROM bot_turn WHERE ${scopeWhere}
       AND (run_id=$5 OR message_id=$6) ORDER BY position LIMIT 1`,
      [...scope, req.runId, req.messageId],
    );
    if (existing) return { existing };
    let target = req.slot;
    if (req.replyToRunId !== undefined) {
      const [parent] = await tx.query<{ slot: number | null }>(
        `SELECT slot FROM bot_turn WHERE ${scopeWhere} AND run_id=$5`,
        [...scope, req.replyToRunId],
      );
      if (parent?.slot == null) return { error: "unknown_run" as const };
      target = parent.slot;
    }
    if (target !== undefined && (!Number.isInteger(target) || target < 0 || target >= limit))
      return { error: "invalid" as const };
    if (target !== undefined && req.replyToRunId === undefined) {
      const [known] = await tx.query(`SELECT id FROM bot_session WHERE ${scopeWhere} AND slot=$5`, [...scope, target]);
      if (!known && target !== 0) return { error: "unknown_run" as const };
      if (!known) target = undefined;
    }
    const directed = target !== undefined;
    // Fixe o slot na admissão para que até o recibo de um pedido em espera
    // identifique a sessão certa. A fila não altera o cérebro de um turno ativo.
    if (target === undefined) {
      const busy = await tx.query<{ run_id: string; slot: number }>(
        `SELECT run_id,slot FROM bot_turn WHERE ${scopeWhere} AND state='running' ORDER BY position`,
        scope,
      );
      target = busy[0]?.slot ?? 0;
      if (busy.some((row) => canFork(row.run_id))) {
        if (busy.length < limit) {
          target = 0;
          while (busy.some((row) => row.slot === target)) target++;
        } else {
          target = busy.at(-1)?.slot ?? 0;
        }
      }
    }
    const [session] = await tx.query<{ id: string }>(
      `INSERT INTO bot_session (workspace_id,bot_id,project_id,conversation_id,slot,brain_kind)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT ON CONSTRAINT bot_session_scope_key DO UPDATE SET slot=EXCLUDED.slot
       RETURNING id`,
      [...scope, target, req.brain.kind],
    );
    if (!session) throw new Error("sessão ausente");
    const [inserted] = await tx.query<{ run_id: string }>(
      `INSERT INTO bot_turn (workspace_id,bot_id,project_id,conversation_id,run_id,message_id,slot,session_id,payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text::jsonb) ON CONFLICT DO NOTHING RETURNING run_id`,
      [
        ...scope,
        req.runId,
        req.messageId,
        target,
        session.id,
        JSON.stringify({
          directed,
          brain: { kind: req.brain.kind, model: req.brain.model },
          ...(req.fallback !== undefined
            ? {
                fallback: {
                  kind: req.fallback.kind,
                  model: req.fallback.model,
                  authorized: req.fallback.authorized === true,
                },
              }
            : {}),
          text: req.text,
          instructions: req.instructions,
        }),
      ],
    );
    if (!inserted) return { error: "session_mismatch" as const };
    return { sessionId: session.id };
  });
}

type Head = {
  run_id: string;
  message_id: string;
  slot: number;
  payload: Pick<TurnRequest, "brain" | "fallback" | "text" | "instructions"> & { directed: boolean };
};

export async function claim(sql: SqlClient, scope: SessionScope, limit: number, canFork: (runId: string) => boolean) {
  return sql.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [scope.conversationId]);
    const [head] = await tx.query<Head>(
      `SELECT run_id,message_id,slot,session_id,payload FROM bot_turn WHERE ${scopeWhere}
       AND state='queued' ORDER BY position LIMIT 1 FOR UPDATE`,
      keys(scope),
    );
    if (!head) return;
    const { slot } = head;
    const busy = await tx.query<{ slot: number; run_id: string }>(
      `SELECT slot,run_id FROM bot_turn WHERE ${scopeWhere} AND state='running'`,
      keys(scope),
    );
    if (busy.length >= limit || busy.some((row) => row.slot === slot)) return;
    // A execução longa pode ter terminado enquanto o pedido aguardava, inclusive em um reinício.
    if (!head.payload.directed && busy.length && !busy.some((row) => canFork(row.run_id))) return;
    const [activeLink] = await tx.query<{ context: string }>(
      `SELECT p.context FROM bot_project bp
         JOIN project p ON p.workspace_id=bp.workspace_id AND p.id=bp.project_id
        WHERE bp.workspace_id=$1 AND bp.bot_id=$2 AND bp.project_id=$3 AND bp.removed_at IS NULL
        FOR SHARE OF bp`,
      [scope.workspaceId, scope.botId, scope.projectId],
    );
    if (!activeLink || !(await channelMemberActive(tx, scope))) {
      await tx.query("UPDATE bot_turn SET state='interrupted',payload=NULL WHERE run_id=$1 AND state='queued'", [
        head.run_id,
      ]);
      return;
    }
    const session = await resolveSession(tx, { ...scope, slot }, head.payload.brain.kind);
    // Confirmar antes de enviar. Após queda, um turno já entregue nunca é repetido.
    await tx.query("UPDATE bot_turn SET state='running' WHERE run_id=$1", [head.run_id]);
    // Skills ligadas ao bot neste projeto (#305): o índice entra no prefixo, em ordem estável por nome.
    const skills = await resolveBotSkills(tx, scope);
    const instructions = withProjectContext(withSkillIndex(head.payload.instructions, skills), activeLink.context);
    return { ...head.payload, instructions, ...session, runId: head.run_id, messageId: head.message_id };
  });
}

export async function queuedScopes(sql: SqlExecutor, botId?: string) {
  return sql.query<SessionScope & Record<string, unknown>>(
    `SELECT DISTINCT workspace_id AS "workspaceId",bot_id AS "botId",project_id AS "projectId",conversation_id AS "conversationId"
     FROM bot_turn WHERE state='queued' AND ($1::uuid IS NULL OR bot_id=$1)`,
    [botId ?? null],
  );
}

/** Falhas que o dono resolve com uma ação e que ficam gravadas no turno (#350). */
export type TurnFailure = "login_required";
export const turnFailure = (code: string | undefined): TurnFailure | undefined =>
  code === "login_required" ? code : undefined;

export async function closeTurn(
  sql: SqlExecutor,
  runId: string,
  state: "completed" | "interrupted" | "failed" | "lost",
  failure?: TurnFailure,
) {
  await sql.query("UPDATE bot_turn SET state=$2,payload=NULL,failure=$3 WHERE run_id=$1 AND state='running'", [
    runId,
    state,
    state === "failed" ? (failure ?? null) : null,
  ]);
}
