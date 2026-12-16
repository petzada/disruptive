import { type AdeSuggestOpen, decodeAdeSuggestOpen } from "../../../../packages/contracts/src/bots/ade-suggestions.ts";
import { type AuditAppendInput, type AuditRecord, lockAuditChain } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import { validBranch } from "../git/proxy.ts";
import type { VerifiedRunScope } from "../tools/gateway.ts";

export function parseSuggestion(args: unknown) {
  let input: AdeSuggestOpen;
  try {
    input = decodeAdeSuggestOpen(args);
  } catch {
    return;
  }
  const { kind, branch, baseBranch, prNumber, title, summary = "", url } = input;
  const repo = input.repo.toLowerCase();
  if (
    !title.trim() ||
    title.includes("\0") ||
    summary.includes("\0") ||
    (kind !== "task" && !branch) ||
    (kind === "pr") !== (prNumber !== undefined) ||
    (branch !== undefined && !validBranch(branch)) ||
    (baseBranch !== undefined && !validBranch(baseBranch))
  )
    return;
  const root = `https://github.com/${repo}`;
  const canonical = prNumber ? `${root}/pull/${prNumber}` : branch ? `${root}/tree/${branch}` : root;
  if (url !== undefined && url !== canonical) return;
  return { ...input, repo, summary, url: prNumber ? canonical : url };
}

export async function createSuggestion(
  tx: SqlExecutor,
  scope: VerifiedRunScope,
  input: NonNullable<ReturnType<typeof parseSuggestion>>,
  audit: (tx: SqlExecutor, input: AuditAppendInput) => Promise<AuditRecord>,
) {
  const { workspaceId, botId, projectId, conversationId, runId } = scope;
  const { kind, repo, prNumber, branch, baseBranch, title, summary, url } = input;
  await lockAuditChain(tx, workspaceId);
  const [row] = await tx.query<{ id: string }>(
    `INSERT INTO ade_suggestion
 (workspace_id, bot_id, project_id, conversation_id, run_id, kind, repo, pr_number, branch, base_branch, title, summary, url)
 SELECT workspace_id, bot_id, project_id, $4, $5, $6, repo, $8, $9, $10, $11, $12, $13
 FROM project_repo JOIN bot_project USING (workspace_id, project_id)
 WHERE workspace_id=$1 AND bot_id=$2 AND project_id=$3 AND repo=$7 AND removed_at IS NULL
 FOR SHARE RETURNING id`,
    [
      workspaceId,
      botId,
      projectId,
      conversationId,
      runId,
      kind,
      repo,
      prNumber ?? null,
      branch ?? null,
      baseBranch ?? null,
      title.trim(),
      summary,
      url ?? null,
    ],
  );
  if (!row) return;
  const { id } = row;
  const record = await audit(tx, {
    workspaceId,
    actor: { type: "bot", id: botId },
    botId,
    action: "ade_suggestion.created",
    target: `ade_suggestion:${id}`,
    purpose: "ade_suggest",
    result: "succeeded",
  });
  await appendEvent(tx, workspaceId, "ade-suggestion.created", {
    id,
    botId,
    projectId,
    conversationId,
    kind,
    repo,
    ...(prNumber ? { prNumber } : {}),
  });
  return { id, audit: record };
}
