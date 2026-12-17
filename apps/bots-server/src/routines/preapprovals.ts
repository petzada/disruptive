import type { SqlExecutor } from "../db/client.ts";
import { recipientsOf } from "../mail/args.ts";
import type { VerifiedRunScope } from "../tools/gateway.ts";

export const repoPattern = /^(?!.*\.\.)(?!\.\/)(?!.*\/\.$)(?!.*\.git$)[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
export const repoTools = new Set(["git.merge_pr", "deploy.trigger", "git.delete_branch"]);
export const sendTools = new Set(["email.send", "whatsapp.send"]);

export function fixedTarget(tool: string, args: Readonly<Record<string, unknown>>) {
  // Ferramentas compostas e destinatários adicionais não têm cobertura implícita.
  if (repoTools.has(tool)) {
    const fields =
      tool === "git.merge_pr"
        ? ["repo", "pr", "number", "method", "sha"]
        : tool === "deploy.trigger"
          ? ["repo", "ref", "environment"]
          : ["repo", "branch"];
    if (Object.keys(args).some((k) => !fields.includes(k))) return null;
    if (args.pr !== undefined && args.number !== undefined) return null;
    for (const [key, value] of Object.entries(args)) {
      if (key === "pr" || key === "number") {
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return null;
      } else if (typeof value !== "string" || !value.trim()) return null;
    }
    return typeof args.repo === "string" && repoPattern.test(args.repo) ? args.repo : null;
  }
  // WhatsApp (#291): o alvo é a conversa (`{chatId, text}`), nunca um número solto.
  if (tool === "whatsapp.send")
    return Object.entries(args).every(([k, v]) => (k === "chatId" || k === "text") && typeof v === "string") &&
      typeof args.chatId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.chatId)
      ? args.chatId.toLowerCase()
      : null;
  // E-mail (#287): `{accountId, to:[um endereço], subject, body, inReplyTo?}`. Mais de um destinatário nunca é coberto.
  if (tool === "email.send") {
    if (!Object.keys(args).every((k) => ["accountId", "to", "subject", "body", "inReplyTo"].includes(k))) return null;
    const recipients = Array.isArray(args.to) && args.to.length === 1 ? recipientsOf(args.to) : null;
    return recipients?.[0] ?? null;
  }
  if (
    sendTools.has(tool) &&
    Object.entries(args).every(
      ([k, v]) => ["to", "subject", "body", "text", "message"].includes(k) && typeof v === "string",
    ) &&
    typeof args.to === "string" &&
    !/[\s,;*]/.test(args.to)
  )
    return args.to;
  return null;
}

// Releitura sob o lock da cadeia a cada chamada. O runner não escolhe rotina nem origem.
export async function coveringRule(tx: SqlExecutor, s: VerifiedRunScope, tool: string, target: string) {
  const [row] = await tx.query<{ routine_id: string }>(
    `
 SELECT r.id AS routine_id FROM routine_run rr
 JOIN routine r ON r.workspace_id=rr.workspace_id AND r.id=rr.routine_id
 JOIN routine_preapproval a ON a.workspace_id=r.workspace_id AND a.routine_id=r.id
 JOIN bot_project bp ON bp.workspace_id=r.workspace_id AND bp.bot_id=r.bot_id AND bp.project_id=r.project_id
 JOIN bot_turn t ON t.run_id=rr.run_id AND t.workspace_id=r.workspace_id AND t.bot_id=r.bot_id
   AND t.project_id=r.project_id AND t.conversation_id=r.conversation_id
 JOIN message m ON m.workspace_id=t.workspace_id AND m.conversation_id=t.conversation_id AND m.id=t.message_id
 WHERE r.workspace_id=$1 AND r.bot_id=$2 AND r.project_id=$3 AND r.conversation_id=$4 AND rr.run_id=$5
 AND t.session_id=$6 AND t.state='running' AND m.source='routine' AND NOT m.untrusted
 AND rr.status='running' AND rr.trigger_source IN ('cron','manual') AND r.state='active' AND bp.removed_at IS NULL
 AND (rr.trigger_source='manual' OR rr.trigger_source=r.trigger_kind)
 AND a.tool=$7 AND a.target_pattern=$8
 AND (NOT $9::boolean OR EXISTS (SELECT 1 FROM project_repo p WHERE p.workspace_id=r.workspace_id
 AND p.project_id=r.project_id AND p.repo=$8 FOR SHARE))
 FOR SHARE`,
    [s.workspaceId, s.botId, s.projectId, s.conversationId, s.runId, s.sessionId, tool, target, repoTools.has(tool)],
  );
  return row?.routine_id;
}
