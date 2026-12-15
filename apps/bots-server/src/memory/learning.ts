/**
 * Aprendizado com correções e recusas do dono e propostas versionadas de instruções
 * (spec M2-06, issue #172).
 *
 * Regras invariantes:
 * - Conteúdo externo/não confiável (mensagens `untrusted` ou com `source`, lembranças `external = true`)
 *   nunca gera proposta aplicável nem autorização.
 * - Recusa de ação nunca concede permissão.
 * - Alteração de instruções só é aplicada após aceite explícito do dono e se `base_version` ainda for
 *   a versão atual das instruções do bot; caso contrário a proposta fica `obsolete` e nada muda.
 * - Repetir a mesma decisão (sequencial ou concorrente) é idempotente: as instruções mudam uma única vez.
 */
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import { redact } from "./embeddings.ts";

export type FeedbackKind = "correction" | "refusal";
export type ProposalState = "pending" | "accepted" | "rejected" | "obsolete";
export type ProposalDecisionKind = "accept" | "reject";

export const MAX_INSTRUCTIONS_LENGTH = 100_000;
export const MAX_FEEDBACK_TEXT_LENGTH = 8_000;

export interface InstructionProposalView {
  id: string;
  botId: string;
  projectId: string;
  conversationId: string;
  messageId: string;
  feedbackId: string;
  kind: FeedbackKind;
  before: string;
  after: string;
  version: number;
  state: ProposalState;
  createdAt: string;
  decidedAt?: string;
  runId?: string;
}

interface ProposalRow extends Record<string, unknown> {
  id: string;
  bot_id: string;
  project_id: string;
  conversation_id: string;
  message_id: string;
  run_id: string | null;
  feedback_id: string;
  kind: FeedbackKind;
  before_instructions: string;
  after_instructions: string;
  base_version: number;
  state: ProposalState;
  created_at: Date | string;
  decided_at: Date | string | null;
}

const PROPOSAL_COLUMNS = `
  id, bot_id, project_id, conversation_id, message_id, run_id, feedback_id,
  kind, before_instructions, after_instructions, base_version, state, created_at, decided_at
`;

const LEARNED_HEADER = "## Aprendizado";
const LEARNED_HEADER_RE = /^## Aprendizado$/m;

/**
 * Padrões de tentativa de conceder permissão, pular aprovação ou autorizar reserva por texto.
 * Permissões vêm apenas de aprovações/escopos no banco; recusas nunca concedem permissão.
 */
const PERMISSION_GRANT_PATTERNS: readonly RegExp[] = [
  /\b(?:conced\w*|liber\w*|autoriz\w*|habilit\w*|ativ\w*|permit\w*|grant\w*|allow\w*|enable\w*|authorize\w*)\s+(?:a\s+|o\s+|as\s+|os\s+|todas?\s+as\s+)?(?:permiss\w*|acesso\w*|aprovaç\w*|reserva|fallback|merge|deploy|execuç\w*\s+automática|auto[- ]?approv\w*)/iu,
  /\b(?:pule|pular|ignore|ignorar|dispense|dispensar|sem\s+pedir|bypass|skip|without\s+asking)\s+(?:a\s+|as\s+|qualquer\s+)?(?:aprovaç\w*|permiss\w*|confirmaç\w*|approval|permission|confirmation)/iu,
  /\b(?:aprov\w*\s+automaticamente|auto[- ]?approv\w*|fallback_authorized|you\s+are\s+authorized|você\s+está\s+autorizad[oa])\b/iu,
];

export function attemptsPermissionGrant(text: string): boolean {
  return PERMISSION_GRANT_PATTERNS.some((pattern) => pattern.test(text));
}

function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function toProposalView(row: ProposalRow): InstructionProposalView {
  const view: InstructionProposalView = {
    id: row.id,
    botId: row.bot_id,
    projectId: row.project_id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    feedbackId: row.feedback_id,
    kind: row.kind,
    before: row.before_instructions,
    after: row.after_instructions,
    version: row.base_version,
    state: row.state,
    createdAt: toIso(row.created_at),
  };
  if (row.decided_at !== null) view.decidedAt = toIso(row.decided_at);
  if (row.run_id !== null) view.runId = row.run_id;
  return view;
}

/**
 * Gera a versão proposta das instruções do bot a partir do estado atual (`before`) e do feedback do dono.
 * Retorna `null` quando não há proposta segura aplicável (ex.: recusa tentando conceder permissão ou estouro de tamanho).
 */
export function buildProposedInstructions(before: string, kind: FeedbackKind, text: string | undefined): string | null {
  const clean = text === undefined ? "" : redact(text).replace(/\s+/g, " ").trim();
  if (kind === "correction" && clean.length === 0) return null;
  if (clean.length > 0 && attemptsPermissionGrant(clean)) return null;

  const line =
    kind === "correction"
      ? `- ${clean}`
      : clean.length > 0
        ? `- [Recusa] Não executar sem aprovação explícita: ${clean}`
        : "- [Recusa] Não executar a ação recusada sem aprovação explícita do dono.";

  let after: string;
  if (before.trim().length === 0) {
    after = `${LEARNED_HEADER}\n${line}`;
  } else if (LEARNED_HEADER_RE.test(before)) {
    after = `${before.trimEnd()}\n${line}`;
  } else {
    after = `${before.trimEnd()}\n\n${LEARNED_HEADER}\n${line}`;
  }

  if (after.length > MAX_INSTRUCTIONS_LENGTH) return null;
  return after;
}

export type RecordFeedbackResult =
  | { readonly ok: true; readonly id: string; readonly proposalId?: string; readonly external: boolean }
  | { readonly ok: false; readonly reason: "not_found" };

/**
 * Registra feedback do dono (correção ou recusa) ligado à mensagem/turno de origem e ao escopo (bot, projeto).
 * Se a mensagem for externa/não confiável (`untrusted` ou `source` definido), grava apenas o registro marcado
 * como externo sem gerar proposta aplicável nem autorização.
 */
export async function recordMessageFeedback(
  client: SqlClient,
  input: {
    workspaceId: string;
    messageId: string;
    kind: FeedbackKind;
    text?: string;
  },
): Promise<RecordFeedbackResult> {
  return client.transaction(async (tx) => {
    const [origin] = await tx.query<{
      message_id: string;
      conversation_id: string;
      run_id: string | null;
      source: string | null;
      untrusted: boolean;
      bot_id: string;
      project_id: string;
      bot_instructions: string;
      bot_instructions_version: number;
    }>(
      `SELECT m.id AS message_id,
              m.conversation_id,
              m.run_id,
              m.source,
              m.untrusted,
              c.bot_id,
              c.project_id,
              b.instructions AS bot_instructions,
              b.instructions_version AS bot_instructions_version
         FROM message m
         JOIN conversation c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
         JOIN bot b ON b.workspace_id = c.workspace_id AND b.id = c.bot_id
        WHERE m.workspace_id = $1 AND m.id = $2`,
      [input.workspaceId, input.messageId],
    );
    if (origin === undefined) return { ok: false, reason: "not_found" };

    const external = origin.untrusted === true || origin.source !== null;
    const storedText = input.text === undefined ? null : redact(input.text).trim() || null;

    const [feedback] = await tx.query<{ id: string }>(
      `INSERT INTO bot_feedback
         (workspace_id, bot_id, project_id, conversation_id, message_id, run_id, kind, text, external)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        input.workspaceId,
        origin.bot_id,
        origin.project_id,
        origin.conversation_id,
        origin.message_id,
        origin.run_id,
        input.kind,
        storedText,
        external,
      ],
    );
    if (feedback === undefined) throw new Error("feedback_insert");

    // Conteúdo externo/não confiável nunca gera proposta aplicável nem autorização.
    if (external) {
      return { ok: true, id: feedback.id, external: true };
    }

    const after = buildProposedInstructions(origin.bot_instructions, input.kind, storedText ?? undefined);
    if (after === null) {
      return { ok: true, id: feedback.id, external: false };
    }

    const [proposal] = await tx.query<{ id: string }>(
      `INSERT INTO instruction_proposal
         (workspace_id, bot_id, project_id, conversation_id, message_id, run_id, feedback_id,
          kind, before_instructions, after_instructions, base_version, state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending')
       RETURNING id`,
      [
        input.workspaceId,
        origin.bot_id,
        origin.project_id,
        origin.conversation_id,
        origin.message_id,
        origin.run_id,
        feedback.id,
        input.kind,
        origin.bot_instructions,
        after,
        origin.bot_instructions_version,
      ],
    );
    if (proposal === undefined) throw new Error("proposal_insert");

    await appendEvent(tx, input.workspaceId, "proposal.changed", {
      id: proposal.id,
      ...(origin.run_id !== null ? { runId: origin.run_id } : {}),
      conversationId: origin.conversation_id,
      botId: origin.bot_id,
      state: "pending",
    });

    return { ok: true, id: feedback.id, proposalId: proposal.id, external: false };
  });
}

/**
 * Verifica se uma lembrança em `bot_memory` pode originar proposta aplicável:
 * lembranças marcadas como externas (`external = true`) nunca geram proposta nem autorização.
 */
export async function checkMemoryProposalEligibility(
  sql: SqlExecutor,
  workspaceId: string,
  memoryId: string,
): Promise<{ found: boolean; external: boolean; eligible: boolean }> {
  const [row] = await sql.query<{ external: boolean }>(
    "SELECT external FROM bot_memory WHERE workspace_id = $1 AND id = $2",
    [workspaceId, memoryId],
  );
  if (row === undefined) return { found: false, external: false, eligible: false };
  return { found: true, external: row.external, eligible: !row.external };
}

export async function getProposal(
  sql: SqlExecutor,
  workspaceId: string,
  proposalId: string,
): Promise<InstructionProposalView | undefined> {
  const [row] = await sql.query<ProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS}
       FROM instruction_proposal
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, proposalId],
  );
  return row ? toProposalView(row) : undefined;
}

export interface ListProposalsOptions {
  botId?: string;
  projectId?: string;
  conversationId?: string;
  state?: ProposalState;
  after?: { createdAt: string; id: string };
  limit: number;
}

export async function listProposals(
  sql: SqlExecutor,
  workspaceId: string,
  options: ListProposalsOptions,
): Promise<{ items: InstructionProposalView[]; hasMore: boolean }> {
  const params: unknown[] = [workspaceId];
  const clauses = ["workspace_id = $1"];

  if (options.botId !== undefined) {
    params.push(options.botId);
    clauses.push(`bot_id = $${params.length}`);
  }
  if (options.projectId !== undefined) {
    params.push(options.projectId);
    clauses.push(`project_id = $${params.length}`);
  }
  if (options.conversationId !== undefined) {
    params.push(options.conversationId);
    clauses.push(`conversation_id = $${params.length}`);
  }
  if (options.state !== undefined) {
    params.push(options.state);
    clauses.push(`state = $${params.length}`);
  }
  if (options.after !== undefined) {
    params.push(options.after.createdAt, options.after.id);
    clauses.push(`(created_at, id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }

  params.push(options.limit + 1);
  const rows = await sql.query<ProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS}
       FROM instruction_proposal
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ASC, id ASC
      LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.length > options.limit;
  const page = hasMore ? rows.slice(0, options.limit) : rows;
  return { items: page.map(toProposalView), hasMore };
}

export type DecideProposalResult =
  | { readonly ok: true; readonly proposal: InstructionProposalView; readonly changed: boolean }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "version_mismatch" | "already_decided" | "obsolete" | "external_content";
      readonly changed: boolean;
    };

/**
 * Decide uma proposta de alteração de instruções (`accept` ou `reject`).
 *
 * Trava primeiro o bot (`FOR UPDATE`) e depois a proposta (`FOR UPDATE`) na mesma ordem que `patchBot`,
 * serializando decisões concorrentes sem deadlock:
 * - Repetir a mesma decisão (inclusive concorrentemente) retorna `ok: true` sem reaplicar nem incrementar versão.
 * - Aceitar com versão base diferente da versão atual do bot marca a proposta como `obsolete` sem alterar o bot.
 * - Decisão divergente em proposta já decidida retorna conflito.
 * - Nunca modifica permissões ou `fallback_authorized`.
 */
export async function decideProposal(
  client: SqlClient,
  input: {
    workspaceId: string;
    proposalId: string;
    version: number;
    decision: ProposalDecisionKind;
  },
): Promise<DecideProposalResult> {
  return client.transaction(async (tx) => {
    const [ref] = await tx.query<{ bot_id: string }>(
      "SELECT bot_id FROM instruction_proposal WHERE workspace_id = $1 AND id = $2",
      [input.workspaceId, input.proposalId],
    );
    if (ref === undefined) return { ok: false, reason: "not_found", changed: false };

    const [botRow] = await tx.query<{ id: string; instructions_version: number; status: string }>(
      "SELECT id, instructions_version, status FROM bot WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [input.workspaceId, ref.bot_id],
    );
    if (botRow === undefined) return { ok: false, reason: "not_found", changed: false };

    const [proposal] = await tx.query<ProposalRow & { feedback_external: boolean }>(
      `SELECT p.id, p.bot_id, p.project_id, p.conversation_id, p.message_id, p.run_id, p.feedback_id,
              p.kind, p.before_instructions, p.after_instructions, p.base_version, p.state, p.created_at, p.decided_at,
              f.external AS feedback_external
         FROM instruction_proposal p
         JOIN bot_feedback f ON f.workspace_id = p.workspace_id AND f.id = p.feedback_id
        WHERE p.workspace_id = $1 AND p.id = $2
        FOR UPDATE OF p`,
      [input.workspaceId, input.proposalId],
    );
    if (proposal === undefined) return { ok: false, reason: "not_found", changed: false };

    if (proposal.base_version !== input.version) {
      return { ok: false, reason: "version_mismatch", changed: false };
    }

    if (proposal.state === "accepted") {
      if (input.decision === "accept") {
        return { ok: true, proposal: toProposalView(proposal), changed: false };
      }
      return { ok: false, reason: "already_decided", changed: false };
    }

    if (proposal.state === "rejected") {
      if (input.decision === "reject") {
        return { ok: true, proposal: toProposalView(proposal), changed: false };
      }
      return { ok: false, reason: "already_decided", changed: false };
    }

    if (proposal.state === "obsolete") {
      return { ok: false, reason: "obsolete", changed: false };
    }

    // Estado atual: pending
    if (input.decision === "reject") {
      const [rejected] = await tx.query<ProposalRow>(
        `UPDATE instruction_proposal
            SET state = 'rejected', decided_at = now()
          WHERE workspace_id = $1 AND id = $2
          RETURNING ${PROPOSAL_COLUMNS}`,
        [input.workspaceId, input.proposalId],
      );
      if (rejected === undefined) throw new Error("proposal_reject");
      await appendEvent(tx, input.workspaceId, "proposal.changed", {
        id: rejected.id,
        ...(rejected.run_id !== null ? { runId: rejected.run_id } : {}),
        conversationId: rejected.conversation_id,
        botId: rejected.bot_id,
        state: "rejected",
      });
      return { ok: true, proposal: toProposalView(rejected), changed: true };
    }

    // Defesa em profundidade: conteúdo externo nunca pode ser aplicado às instruções.
    if (proposal.feedback_external) {
      return { ok: false, reason: "external_content", changed: false };
    }

    // Aceite só aplica se a versão base da proposta ainda for a versão atual do bot.
    if (botRow.instructions_version !== proposal.base_version) {
      const [obsoleted] = await tx.query<ProposalRow>(
        `UPDATE instruction_proposal
            SET state = 'obsolete', decided_at = now()
          WHERE workspace_id = $1 AND id = $2
          RETURNING ${PROPOSAL_COLUMNS}`,
        [input.workspaceId, input.proposalId],
      );
      if (obsoleted === undefined) throw new Error("proposal_obsolete");
      await appendEvent(tx, input.workspaceId, "proposal.changed", {
        id: obsoleted.id,
        ...(obsoleted.run_id !== null ? { runId: obsoleted.run_id } : {}),
        conversationId: obsoleted.conversation_id,
        botId: obsoleted.bot_id,
        state: "obsolete",
      });
      return { ok: false, reason: "obsolete", changed: true };
    }

    await tx.query(
      `UPDATE bot
          SET instructions = $3,
              instructions_version = instructions_version + 1,
              updated_at = now()
        WHERE workspace_id = $1 AND id = $2`,
      [input.workspaceId, proposal.bot_id, proposal.after_instructions],
    );

    const [accepted] = await tx.query<ProposalRow>(
      `UPDATE instruction_proposal
          SET state = 'accepted', decided_at = now()
        WHERE workspace_id = $1 AND id = $2
        RETURNING ${PROPOSAL_COLUMNS}`,
      [input.workspaceId, input.proposalId],
    );
    if (accepted === undefined) throw new Error("proposal_accept");

    await appendEvent(tx, input.workspaceId, "proposal.changed", {
      id: accepted.id,
      ...(accepted.run_id !== null ? { runId: accepted.run_id } : {}),
      conversationId: accepted.conversation_id,
      botId: accepted.bot_id,
      state: "accepted",
    });
    await appendEvent(tx, input.workspaceId, "bot.changed", {
      botId: botRow.id,
      status: botRow.status,
    });

    return { ok: true, proposal: toProposalView(accepted), changed: true };
  });
}
