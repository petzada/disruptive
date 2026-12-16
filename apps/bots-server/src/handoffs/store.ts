/**
 * Persistência de handoffs ADE → bot (spec M3-02, issue #238).
 * Grava `message` (dono confiável), `case_handoff`, `case_handoff_file`, eventos (`message.created`,
 * `handoff.created`) e auditoria (`handoff.created`, sem conteúdo do resumo) na mesma transação.
 */
import type {
  CaseHandoff,
  CaseHandoffCreateRequest,
  CaseHandoffFile,
  CaseHandoffFileKind,
  CaseHandoffSummary,
  CaseHandoffWarning,
} from "../../../../packages/contracts/src/bots/handoffs.ts";
import { appendAudit } from "../audit/chain.ts";
import type { ConversationScope } from "../bots/store.ts";
import type { SqlExecutor } from "../db/client.ts";
import type { Brain } from "../db/schema.ts";
import { appendEvent } from "../events/log.ts";

const MAX_MESSAGE_CHARS = 100_000;

interface HandoffRow extends Record<string, unknown> {
  id: string;
  bot_id: string;
  project_id: string;
  conversation_id: string;
  message_id: string;
  source_thread_id: string;
  repo: string | null;
  branch: string | null;
  commit_sha: string | null;
  summary: CaseHandoffSummary;
  created_at: Date | string;
}

interface HandoffFileRow extends Record<string, unknown> {
  id: string;
  path: string;
  kind: CaseHandoffFileKind;
  excerpt: string | null;
  sha256: string | null;
  created_at: Date | string;
}

function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function toFileView(row: HandoffFileRow): CaseHandoffFile {
  return {
    id: row.id,
    path: row.path,
    kind: row.kind,
    ...(row.excerpt !== null ? { excerpt: row.excerpt } : {}),
    ...(row.sha256 !== null ? { sha256: row.sha256 } : {}),
    createdAt: toIso(row.created_at),
  };
}

function toSummaryView(summary: CaseHandoffSummary): CaseHandoffSummary {
  return {
    objective: summary.objective,
    done: summary.done,
    remaining: summary.remaining,
    ...(summary.notes !== undefined ? { notes: summary.notes } : {}),
  };
}

/**
 * Ponto único de verificação de vínculo ativo em `bot_project`.
 * Quando a PR #260 (projetos) adicionar `bot_project.removed_at`, basta incluir `AND removed_at IS NULL` aqui.
 */
export async function hasActiveBotProjectLink(
  sql: SqlExecutor,
  workspaceId: string,
  botId: string,
  projectId: string,
): Promise<boolean> {
  const [row] = await sql.query<{ bot_id: string }>(
    "SELECT bot_id FROM bot_project WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3",
    [workspaceId, botId, projectId],
  );
  return row !== undefined;
}

/**
 * Monta o texto estruturado da mensagem do dono na DM, respeitando o limite da coluna `message.text` (100.000 chars).
 * Os trechos completos continuam persistidos em `case_handoff_file`.
 */
export function formatHandoffMessageText(input: {
  repo?: string;
  branch?: string;
  commitSha?: string;
  summary: CaseHandoffSummary;
  files: CaseHandoffCreateRequest["files"];
}): string {
  const lines: string[] = ["[Passar caso]"];
  if (input.repo !== undefined) lines.push(`Repositório: ${input.repo}`);
  if (input.branch !== undefined) lines.push(`Branch: ${input.branch}`);
  if (input.commitSha !== undefined) lines.push(`Commit: ${input.commitSha}`);

  lines.push("", `Objetivo:\n${input.summary.objective}`);
  if (input.summary.done.trim().length > 0) lines.push("", `Feito:\n${input.summary.done}`);
  if (input.summary.remaining.trim().length > 0) lines.push("", `Falta:\n${input.summary.remaining}`);
  if (input.summary.notes !== undefined && input.summary.notes.trim().length > 0) {
    lines.push("", `Notas:\n${input.summary.notes}`);
  }

  if (input.files.length > 0) {
    lines.push("", "Arquivos:");
    for (const file of input.files) {
      lines.push(`- ${file.path} (${file.kind})`);
    }
  }

  let text = lines.join("\n");
  for (const file of input.files) {
    if (file.kind !== "snippet" || file.excerpt === undefined) continue;
    const header = `\n\n--- ${file.path} ---\n`;
    const remaining = MAX_MESSAGE_CHARS - text.length;
    if (remaining <= header.length + 16) break;
    const budget = remaining - header.length;
    if (file.excerpt.length <= budget) {
      text += header + file.excerpt;
    } else {
      const suffix = "\n... [truncado]";
      text += header + file.excerpt.slice(0, Math.max(0, budget - suffix.length)) + suffix;
      break;
    }
  }

  return text.length <= MAX_MESSAGE_CHARS ? text : text.slice(0, MAX_MESSAGE_CHARS);
}

export type PersistCaseHandoffResult =
  | {
      readonly ok: true;
      readonly duplicate: boolean;
      readonly hasTurn: boolean;
      readonly handoffId: string;
      readonly conversationId: string;
      readonly messageId: string;
      readonly runId: string;
      readonly text: string;
      readonly warnings: readonly CaseHandoffWarning[];
      readonly scope: ConversationScope;
    }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "bot_not_in_project" | "conflict";
    };

export async function persistCaseHandoff(
  tx: SqlExecutor,
  input: {
    workspaceId: string;
    deviceId: string;
    request: CaseHandoffCreateRequest;
  },
): Promise<PersistCaseHandoffResult> {
  const botId = input.request.botId.toLowerCase();
  const projectId = input.request.projectId.toLowerCase();
  const clientMessageId = input.request.clientMessageId.toLowerCase();
  const repo = input.request.repo?.toLowerCase();
  const branch = input.request.branch;
  const commitSha = input.request.commitSha?.toLowerCase();
  const sourceThreadId = input.request.sourceThreadId.trim();
  const summary: CaseHandoffSummary = {
    objective: input.request.summary.objective.trim(),
    done: input.request.summary.done,
    remaining: input.request.summary.remaining,
    ...(input.request.summary.notes !== undefined ? { notes: input.request.summary.notes } : {}),
  };

  const [botRow] = await tx.query<{
    id: string;
    name: string;
    instructions: string;
    brain: Brain;
    fallback: Brain | null;
    fallback_authorized: boolean;
  }>(
    `SELECT id, name, instructions, brain, fallback, fallback_authorized
       FROM bot
      WHERE workspace_id = $1 AND id = $2
      FOR KEY SHARE`,
    [input.workspaceId, botId],
  );
  if (botRow === undefined) return { ok: false, reason: "not_found" };

  const [projRow] = await tx.query<{ id: string; name: string; personal: boolean }>(
    `SELECT id, name, personal
       FROM project
      WHERE workspace_id = $1 AND id = $2
      FOR KEY SHARE`,
    [input.workspaceId, projectId],
  );
  if (projRow === undefined) return { ok: false, reason: "not_found" };

  if (!(await hasActiveBotProjectLink(tx, input.workspaceId, botId, projectId))) {
    return { ok: false, reason: "bot_not_in_project" };
  }

  let conversationId: string;
  const [insertedConv] = await tx.query<{ id: string }>(
    `INSERT INTO conversation (workspace_id, kind, bot_id, project_id)
     VALUES ($1, 'dm', $2, $3)
     ON CONFLICT ON CONSTRAINT conversation_dm_scope_key DO NOTHING
     RETURNING id`,
    [input.workspaceId, botId, projectId],
  );
  if (insertedConv !== undefined) {
    conversationId = insertedConv.id;
  } else {
    const [existingConv] = await tx.query<{ id: string }>(
      "SELECT id FROM conversation WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3",
      [input.workspaceId, botId, projectId],
    );
    if (existingConv === undefined) throw new Error("conversation_missing");
    conversationId = existingConv.id;
  }

  const warnings: CaseHandoffWarning[] = [];
  if (repo !== undefined) {
    const [repoRow] = await tx.query<{ id: string }>(
      "SELECT id FROM project_repo WHERE workspace_id = $1 AND project_id = $2 AND repo = $3",
      [input.workspaceId, projectId, repo],
    );
    if (repoRow === undefined) warnings.push("repo_not_in_project");
  }

  const scope: ConversationScope = {
    conversationId,
    workspaceId: input.workspaceId,
    botId,
    projectId,
    botName: botRow.name,
    botInstructions: botRow.instructions,
    botBrain: botRow.brain,
    botFallback:
      botRow.fallback === null
        ? null
        : {
            kind: botRow.fallback.kind,
            model: botRow.fallback.model,
            authorized: botRow.fallback_authorized === true,
          },
    projectName: projRow.name,
    projectPersonal: projRow.personal,
  };

  // Deduplicação por (workspace, conversation, clientMessageId) sob lock da conversa.
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`msg:${conversationId}`]);
  const [existingMsg] = await tx.query<{ id: string; run_id: string | null; text: string }>(
    `SELECT id, run_id, text
       FROM message
      WHERE workspace_id = $1 AND conversation_id = $2 AND client_message_id = $3`,
    [input.workspaceId, conversationId, clientMessageId],
  );
  if (existingMsg !== undefined) {
    if (existingMsg.run_id === null) return { ok: false, reason: "conflict" };
    const [existingHandoff] = await tx.query<{ id: string }>(
      `SELECT id FROM case_handoff
        WHERE workspace_id = $1 AND conversation_id = $2 AND message_id = $3`,
      [input.workspaceId, conversationId, existingMsg.id],
    );
    if (existingHandoff === undefined) return { ok: false, reason: "conflict" };
    const [turn] = await tx.query<{ run_id: string }>(
      `SELECT run_id FROM bot_turn
        WHERE workspace_id = $1 AND conversation_id = $2 AND (run_id = $3 OR message_id = $4)
        LIMIT 1`,
      [input.workspaceId, conversationId, existingMsg.run_id, existingMsg.id],
    );
    return {
      ok: true,
      duplicate: true,
      hasTurn: turn !== undefined,
      handoffId: existingHandoff.id,
      conversationId,
      messageId: existingMsg.id,
      runId: existingMsg.run_id,
      text: existingMsg.text,
      warnings,
      scope,
    };
  }

  const runId = crypto.randomUUID();
  const messageText = formatHandoffMessageText({
    ...(repo !== undefined ? { repo } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(commitSha !== undefined ? { commitSha } : {}),
    summary,
    files: input.request.files,
  });

  const [insertedMsg] = await tx.query<{ id: string }>(
    `INSERT INTO message (workspace_id, conversation_id, role, text, client_message_id, run_id, untrusted)
     VALUES ($1, $2, 'owner', $3, $4, $5, false)
     RETURNING id`,
    [input.workspaceId, conversationId, messageText, clientMessageId, runId],
  );
  if (insertedMsg === undefined) throw new Error("message_insert");

  await tx.query("UPDATE conversation SET updated_at = now() WHERE workspace_id = $1 AND id = $2", [
    input.workspaceId,
    conversationId,
  ]);

  const [insertedHandoff] = await tx.query<{ id: string }>(
    `INSERT INTO case_handoff
       (workspace_id, bot_id, project_id, conversation_id, message_id, source_thread_id, repo, branch, commit_sha, summary)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text::jsonb)
     RETURNING id`,
    [
      input.workspaceId,
      botId,
      projectId,
      conversationId,
      insertedMsg.id,
      sourceThreadId,
      repo ?? null,
      branch ?? null,
      commitSha ?? null,
      JSON.stringify(summary),
    ],
  );
  if (insertedHandoff === undefined) throw new Error("handoff_insert");

  for (const file of input.request.files) {
    await tx.query(
      `INSERT INTO case_handoff_file (workspace_id, handoff_id, path, kind, excerpt, sha256)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        input.workspaceId,
        insertedHandoff.id,
        file.path,
        file.kind,
        file.kind === "snippet" ? (file.excerpt ?? null) : null,
        file.sha256 ? file.sha256.toLowerCase() : null,
      ],
    );
  }

  await appendEvent(tx, input.workspaceId, "message.created", {
    conversationId,
    messageId: insertedMsg.id,
    runId,
  });
  await appendEvent(tx, input.workspaceId, "handoff.created", {
    handoffId: insertedHandoff.id,
    botId,
    projectId,
    conversationId,
    messageId: insertedMsg.id,
  });

  // Auditoria na mesma transação, sem vazar resumo, caminhos ou conteúdo.
  await appendAudit(tx, {
    workspaceId: input.workspaceId,
    actor: { type: "device", id: input.deviceId },
    botId,
    action: "handoff.created",
    target: `handoff:${insertedHandoff.id}`,
    purpose: "handoff",
    result: "succeeded",
  });

  return {
    ok: true,
    duplicate: false,
    hasTurn: false,
    handoffId: insertedHandoff.id,
    conversationId,
    messageId: insertedMsg.id,
    runId,
    text: messageText,
    warnings,
    scope,
  };
}

export async function getCaseHandoff(
  sql: SqlExecutor,
  workspaceId: string,
  handoffId: string,
): Promise<CaseHandoff | undefined> {
  const [row] = await sql.query<HandoffRow>(
    `SELECT id, bot_id, project_id, conversation_id, message_id, source_thread_id, repo, branch, commit_sha, summary, created_at
       FROM case_handoff
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, handoffId],
  );
  if (row === undefined) return undefined;

  const files = await sql.query<HandoffFileRow>(
    `SELECT id, path, kind, excerpt, sha256, created_at
       FROM case_handoff_file
      WHERE workspace_id = $1 AND handoff_id = $2
      ORDER BY path ASC, id ASC`,
    [workspaceId, handoffId],
  );

  return {
    id: row.id,
    botId: row.bot_id,
    projectId: row.project_id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    sourceThreadId: row.source_thread_id,
    ...(row.repo !== null ? { repo: row.repo } : {}),
    ...(row.branch !== null ? { branch: row.branch } : {}),
    ...(row.commit_sha !== null ? { commitSha: row.commit_sha } : {}),
    summary: toSummaryView(row.summary),
    files: files.map(toFileView),
    createdAt: toIso(row.created_at),
  };
}
