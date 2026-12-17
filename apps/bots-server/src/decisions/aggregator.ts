import {
  type DecisionKind,
  decisionKinds,
  decodeDecisionList,
} from "../../../../packages/contracts/src/bots/decisions.ts";
import type { SqlExecutor } from "../db/client.ts";
import { redact } from "../memory/embeddings.ts";
import { DecisionError, uuid } from "./store.ts";

// Projetar somente os campos públicos. Nunca serializar a linha inteira, nem mesmo para o Vault.
const sources = {
  approval: [
    "tool_approval",
    "version",
    "decided_at",
    "origin_untrusted OR origin_kind IN ('email','web','whatsapp')",
    "'action',action,'target',target,'risk',risk,'cost',cost,'expiresAt',expires_at",
  ],
  key_request: [
    "key_request",
    "version",
    "resolved_at",
    "false",
    "'purpose',purpose,'secretName',secret_name,'expiresAt',expires_at",
  ],
  instruction_proposal: [
    "instruction_proposal",
    "base_version",
    "decided_at",
    "false",
    "'before',before_instructions,'after',after_instructions",
  ],
  routine_proposal: [
    "routine_proposal",
    "version",
    "decided_at",
    "false",
    "'name',draft->>'name','prompt',draft->>'prompt','triggerKind',draft->>'triggerKind'",
  ],
  memory_proposal: [
    "memory_proposal",
    "version",
    "decided_at",
    "external",
    "'scope',scope,'proposedContent',proposed_content,'reason',reason",
  ],
  draft: [
    "decision_draft",
    "version",
    "decided_at",
    "external",
    "'channelKind',channel_kind,'target',target,'subject',subject,'body',body,'accountId',account_id,'inReplyTo',in_reply_to",
  ],
} satisfies Record<DecisionKind, [string, string, string, string, string]>;

function selectKind(kind: DecisionKind) {
  const [table, version, decided, external, fields] = sources[kind];
  return `SELECT '${kind}' AS kind,id,workspace_id,bot_id,project_id,conversation_id,run_id,state,created_at,
 ${version} AS version,${decided} AS decided_at,${external} AS external,jsonb_build_object(${fields}) AS details
 FROM ${table} WHERE workspace_id=$1`;
}

function cursor(raw: string | undefined) {
  if (raw === undefined) return [null, null, null];
  if (!/^[\w-]{1,160}$/.test(raw)) throw new DecisionError();
  const [date, id, kind, ...extra] = Buffer.from(raw, "base64url").toString().split("|");
  if (
    !date ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString() !== `${date.slice(0, 23)}Z` ||
    !id ||
    !uuid.test(id) ||
    !decisionKinds.some((k) => k === kind) ||
    extra.length
  )
    throw new DecisionError();
  return [date, id, kind];
}

export async function listDecisions(sql: SqlExecutor, workspaceId: string, q: Record<string, string | undefined>) {
  const { state = "pending", kind, botId, projectId, after, limit = "50" } = q;
  if (
    Object.keys(q).some((k) => !["state", "kind", "botId", "projectId", "after", "limit"].includes(k)) ||
    !["pending", "resolved"].includes(state) ||
    !/^([1-9]\d?|100)$/.test(limit) ||
    (botId !== undefined && !uuid.test(botId)) ||
    (projectId !== undefined && !uuid.test(projectId))
  )
    throw new DecisionError();
  const kinds = decisionKinds.filter((k) => kind === undefined || kind === k);
  if (!kinds.length) throw new DecisionError();
  // Uma só fotografia para página e contador. Preserva microssegundos e desempata UUIDs iguais entre fontes.
  const [row] = await sql.query<{ counts: unknown; items: Record<string, unknown>[] }>(
    `WITH feed AS (${kinds.map(selectKind).join(" UNION ALL ")}),
 page AS (
 SELECT f.*,to_char(f.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp
 FROM feed f JOIN bot_project bp USING(workspace_id,bot_id,project_id)
 WHERE bp.removed_at IS NULL AND state ${state === "pending" ? "=" : "<>"} 'pending'
 AND ($2::uuid IS NULL OR bot_id=$2) AND ($3::uuid IS NULL OR project_id=$3)
 AND ($4::timestamptz IS NULL OR (f.created_at,f.id,kind)<($4,$5::uuid,$6::text))
 ORDER BY f.created_at DESC,f.id DESC,kind DESC LIMIT $7
 )
 SELECT decision_counts($1) AS counts,coalesce(jsonb_agg(jsonb_strip_nulls(details||jsonb_build_object(
 'kind',kind,'id',id,'botId',bot_id,'projectId',project_id,'conversationId',conversation_id,'runId',run_id,
 'state',state,'version',version,'external',external,'createdAt',stamp,'decidedAt',decided_at))
 ORDER BY created_at DESC,id DESC,kind DESC),'[]') AS items FROM page`,
    [workspaceId, botId ?? null, projectId ?? null, ...cursor(after), Number(limit) + 1],
  );
  if (!row) throw new Error("decision_list");
  const more = row.items.length > Number(limit);
  if (more) row.items.pop();
  for (const item of row.items)
    for (const [key, value] of Object.entries(item)) if (typeof value === "string") item[key] = redact(value);
  const last = row.items.at(-1);
  const nextCursor =
    more && last ? Buffer.from([last.createdAt, last.id, last.kind].join("|")).toString("base64url") : null;
  return decodeDecisionList({ ...row, nextCursor });
}
