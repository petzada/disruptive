import {
  type DraftDecisionRequest,
  decodeDraftInput,
  decodeMemoryProposalInput,
  type MemoryDecisionRequest,
} from "../../../../packages/contracts/src/bots/decisions.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { hashBody } from "../bots/store.ts";
import type { SqlExecutor } from "../db/client.ts";
import type { DeviceAuth } from "../devices/store.ts";
import { appendEvent } from "../events/log.ts";
import { draftRecipients, validInReplyTo } from "../mail/args.ts";
import { enqueueMail, MailOutboxError } from "../mail/outbox.ts";
import { mailAccessFor } from "../mail/store.ts";
import { type Embeddings, redact, vectorFor } from "../memory/embeddings.ts";
import { MemoryStore } from "../memory/store.ts";
import { createProjectMemory } from "../projects/store.ts";
import { type InvalidArgsDetail, schemaIssueDetail } from "../tools/arg-errors.ts";
import type { VerifiedRunScope } from "../tools/gateway.ts";
import { isExternalOrigin, originFromMessage } from "../tools/policy.ts";
import { chars, MAX_SEND_TEXT } from "../whatsapp/args.ts";
import { enqueueSend } from "../whatsapp/outbox.ts";
import { resolveLevel } from "../whatsapp/scopes.ts";

export class DecisionError extends Error {
  constructor(
    readonly code: "invalid_input" | "conflict" | "not_found" = "invalid_input",
    /** Campo que falhou, para a resposta da ferramenta ao modelo (#362). A API HTTP usa só `code`. */
    readonly detail?: InvalidArgsDetail,
  ) {
    super(code);
  }
}
export const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const invalid = (field: string, expected: string, problem: InvalidArgsDetail["problem"] = "invalid") =>
  new DecisionError("invalid_input", { field, problem, expected });
export function parseInput<T>(decode: (value: unknown) => T, value: unknown) {
  try {
    return decode(value);
  } catch (error) {
    throw new DecisionError("invalid_input", schemaIssueDetail(error));
  }
}

export async function createPending(
  tx: SqlExecutor,
  scope: VerifiedRunScope,
  callId: string,
  name: "memory.propose" | "draft.create",
  args: unknown,
  audit: typeof appendAudit,
) {
  const { workspaceId, botId, projectId, conversationId, runId, sessionId } = scope;
  await lockAuditChain(tx, workspaceId);
  const [turn] = await tx.query<{ source: string | null; untrusted: boolean }>(
    `
 SELECT m.source,m.untrusted FROM bot_turn t JOIN bot_project bp USING(workspace_id,bot_id,project_id)
 JOIN conversation c ON c.workspace_id=t.workspace_id AND c.bot_id=t.bot_id AND c.project_id=t.project_id AND c.id=t.conversation_id
 JOIN message m ON m.workspace_id=t.workspace_id AND m.id=t.message_id AND m.conversation_id=c.id
 WHERE t.workspace_id=$1 AND t.bot_id=$2 AND t.project_id=$3 AND t.conversation_id=$4 AND t.run_id=$5
 AND t.session_id=$6 AND t.state='running' AND bp.removed_at IS NULL FOR SHARE`,
    [workspaceId, botId, projectId, conversationId, runId, sessionId],
  );
  if (!turn) throw new DecisionError("not_found");
  const external = isExternalOrigin(scope.origin) || isExternalOrigin(originFromMessage(turn.source, turn.untrusted));
  const table = name === "memory.propose" ? "memory_proposal" : "decision_draft";
  const input =
    name === "memory.propose" ? parseInput(decodeMemoryProposalInput, args) : parseInput(decodeDraftInput, args);
  if ("scope" in input && external && input.scope === "global")
    throw invalid("scope", '"project": um turno com conteúdo externo não propõe lembrança global');
  if (!("scope" in input) && input.channelKind === "whatsapp") await checkWhatsAppDraft(tx, scope, input);
  // Conta e resposta só existem no rascunho de e-mail (#287).
  if (!("scope" in input) && input.channelKind !== "email" && (input.accountId ?? input.inReplyTo) !== undefined)
    throw invalid(input.accountId !== undefined ? "accountId" : "inReplyTo", "só com channelKind email", "unexpected");
  const mail = !("scope" in input) && input.channelKind === "email" ? await checkMailDraft(tx, scope, input) : null;
  const fields =
    "scope" in input
      ? { scope: input.scope, proposed_content: redact(input.proposedContent), reason: redact(input.reason ?? "") }
      : {
          channel_kind: input.channelKind,
          target: mail ? mail.recipients.join(", ") : redact(input.target),
          subject: input.subject === undefined ? null : redact(input.subject),
          body: redact(input.body),
          ...(mail ? { account_id: mail.accountId, in_reply_to: input.inReplyTo ?? null } : {}),
        };
  const params = [
    workspaceId,
    botId,
    projectId,
    conversationId,
    runId,
    callId,
    external,
    hashBody(JSON.stringify(input)),
  ];
  const columns = Object.keys(fields);
  const [row] = await tx.query<{ id: string }>(
    `INSERT INTO ${table}
 (workspace_id,bot_id,project_id,conversation_id,run_id,call_id,external,call_hash,${columns.join(",")})
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,${columns.map((_, i) => `$${i + 9}`).join(",")})
 ON CONFLICT (workspace_id,run_id,call_id) DO NOTHING RETURNING id`,
    [...params, ...Object.values(fields)],
  );
  const [existing] = row
    ? [row]
    : await tx.query<{ id: string }>(
        `SELECT id FROM ${table} WHERE workspace_id=$1 AND bot_id=$2 AND project_id=$3 AND conversation_id=$4 AND run_id=$5 AND call_id=$6 AND external=$7 AND call_hash=$8`,
        params,
      );
  if (!existing) throw new DecisionError("conflict");
  const record = await audit(tx, {
    workspaceId,
    botId,
    actor: { type: "bot", id: botId },
    action: row ? name : "decision.replayed",
    target: `${table}:${existing.id}`,
    purpose: "decision",
    result: "succeeded",
  });
  return { id: existing.id, audit: record };
}

type Item = {
  bot_id: string;
  project_id: string;
  external: boolean;
  scope: "global" | "project" | null;
  content: string;
  version: number;
  state: string;
  channel_kind: string | null;
  target: string | null;
  subject: string | null;
  account_id: string | null;
  in_reply_to: string | null;
};

/**
 * Rascunho de WhatsApp (spec M4-03 §Regras 4; #291): o alvo é uma conversa de terceiros do workspace (UUID), com
 * conta ativa, onde o bot não está `blocked` no projeto do turno, e o texto cabe num envio (4096 caracteres).
 */
async function checkWhatsAppDraft(
  tx: SqlExecutor,
  scope: VerifiedRunScope,
  input: { readonly target: string; readonly body: string },
): Promise<void> {
  const target = input.target.trim().toLowerCase();
  if (!uuid.test(target)) throw invalid("target", "id (uuid) de uma conversa de WhatsApp do workspace");
  if (chars(input.body) > MAX_SEND_TEXT) throw invalid("body", `até ${MAX_SEND_TEXT} caracteres no WhatsApp`);
  const level = await resolveLevel(tx, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    botId: scope.botId,
    chatId: target,
  });
  if (level === "blocked") throw invalid("target", "conversa em que este bot não está bloqueado neste projeto");
}
/**
 * Rascunho de WhatsApp aprovado: confere de novo o nível (pode ter virado `blocked` desde a criação) e põe o texto na
 * fila, uma vez só por rascunho (`whatsapp_outbox.draft_id`), na mesma transação da aprovação (#291).
 */
async function sendWhatsAppDraft(tx: SqlExecutor, workspaceId: string, id: string, item: Item, content: string) {
  const chatId = (item.target ?? "").trim().toLowerCase();
  if (!uuid.test(chatId) || chars(content) > MAX_SEND_TEXT) throw new DecisionError("conflict");
  const level = await resolveLevel(tx, { workspaceId, projectId: item.project_id, botId: item.bot_id, chatId });
  if (level === "blocked") throw new DecisionError("conflict");
  const queued = await enqueueSend(tx, { workspaceId, chatId, botId: item.bot_id, draftId: id, text: content });
  if (queued === "invalid_text") throw new DecisionError("invalid_input");
}

/**
 * Rascunho de e-mail (spec M4-02 §Regras de segurança 5 e 7; #287): a conta é do projeto do turno, o bot tem vínculo
 * ativo e `canSend` nela, e o alvo traz de 1 a 10 endereços separados por vírgula. Destinatário fora do escopo é
 * justamente o caso do rascunho: o dono vê o texto inteiro e decide.
 */
async function checkMailDraft(
  tx: SqlExecutor,
  scope: VerifiedRunScope,
  input: { readonly target: string; readonly accountId?: string; readonly inReplyTo?: string },
): Promise<{ accountId: string; recipients: string[] }> {
  const recipients = draftRecipients(input.target);
  const accountId = input.accountId?.toLowerCase();
  if (!recipients) throw invalid("target", "de 1 a 10 endereços de e-mail separados por vírgula");
  if (!accountId) throw invalid("accountId", "id da conta de e-mail do projeto de onde sai", "missing");
  if (input.inReplyTo !== undefined && !validInReplyTo(input.inReplyTo))
    throw invalid("inReplyTo", "id de mensagem de email.search ou <Message-ID>");
  const access = await mailAccessFor(tx, { ...scope, accountId });
  if (!access?.canSend || access.state === "disabled")
    throw invalid("accountId", "conta de e-mail do projeto, ativa e com envio liberado para este bot");
  return { accountId, recipients };
}

/**
 * Rascunho de e-mail aprovado: confere de novo o acesso (pode ter mudado desde a criação) e põe a mensagem na
 * `mail_outbox`, uma vez só por rascunho (`draft_id`), na mesma transação da aprovação (#287).
 */
async function sendMailDraft(tx: SqlExecutor, workspaceId: string, id: string, item: Item, content: string) {
  const recipients = draftRecipients(item.target ?? "");
  if (!recipients || !item.account_id) throw new DecisionError("conflict");
  const access = await mailAccessFor(tx, {
    workspaceId,
    accountId: item.account_id,
    botId: item.bot_id,
    projectId: item.project_id,
  });
  if (!access?.canSend || access.state === "disabled") throw new DecisionError("conflict");
  try {
    await enqueueMail(tx, {
      workspaceId,
      accountId: item.account_id,
      botId: item.bot_id,
      draftId: id,
      recipients,
      subject: item.subject ?? "",
      body: content,
      ...(item.in_reply_to ? { inReplyTo: item.in_reply_to } : {}),
    });
  } catch (error) {
    if (error instanceof MailOutboxError) throw new DecisionError("invalid_input");
    throw error;
  }
}

async function saveMemory(
  tx: SqlExecutor,
  workspaceId: string,
  item: Item,
  content: string,
  provider: Embeddings | undefined,
) {
  const scope = { workspaceId, botId: item.bot_id, projectId: item.project_id };
  if (item.scope === "global") {
    if (item.external) throw new DecisionError("conflict");
    await new MemoryStore(tx, provider).index(scope, { kind: "technique", content, external: false });
    return;
  }
  const memory = await createProjectMemory(tx, workspaceId, item.project_id, content);
  if (memory === "not_found") throw new DecisionError("not_found");
  const embedding = await vectorFor(provider, scope, content);
  await tx.query(
    "UPDATE project_memory SET author_bot_id=$3,external=$4,embedding=$5::vector WHERE workspace_id=$1 AND id=$2",
    [workspaceId, memory.id, item.bot_id, item.external, embedding],
  );
  await appendEvent(tx, workspaceId, "project.changed", { projectId: item.project_id });
}

const states = { accept: "accepted", reject: "rejected", approve: "approved", discard: "discarded" } as const;
export async function decide(
  tx: SqlExecutor,
  device: DeviceAuth,
  id: string,
  input: MemoryDecisionRequest | DraftDecisionRequest,
  provider: Embeddings | undefined,
) {
  const { workspaceId, deviceId } = device;
  const memory = input.decision === "accept" || input.decision === "reject";
  const table = memory ? "memory_proposal" : "decision_draft";
  const column = memory ? "proposed_content" : "body";
  const state = states[input.decision];
  const [item] = await tx.query<Item>(
    `SELECT bot_id,project_id,external,${memory ? "scope" : "NULL AS scope"},${column} AS content,state,version,
 ${memory ? "NULL AS channel_kind,NULL AS target,NULL AS subject,NULL AS account_id,NULL AS in_reply_to" : "channel_kind,target,subject,account_id,in_reply_to"}
 FROM ${table} d JOIN bot_project bp USING(workspace_id,bot_id,project_id)
 WHERE workspace_id=$1 AND d.id=$2 AND bp.removed_at IS NULL FOR UPDATE OF d FOR SHARE OF bp`,
    [workspaceId, id],
  );
  if (!item) throw new DecisionError("not_found");
  const edit =
    input.decision === "accept" ? input.editedContent : input.decision === "approve" ? input.editedBody : undefined;
  const content = redact(edit ?? item.content);
  const result = { id, state, version: input.version + 1 };
  if (item.state === state && item.version === result.version && item.content === content) return result;
  if (item.state !== "pending" || item.version !== input.version) throw new DecisionError("conflict");
  if (input.decision === "accept") await saveMemory(tx, workspaceId, item, content, provider);
  if (input.decision === "approve" && item.channel_kind === "whatsapp")
    await sendWhatsAppDraft(tx, workspaceId, id, item, content);
  if (input.decision === "approve" && item.channel_kind === "email")
    await sendMailDraft(tx, workspaceId, id, item, content);
  await tx.query(
    `UPDATE ${table} SET state=$3,${column}=$4,version=version+1,decided_at=now() WHERE workspace_id=$1 AND id=$2`,
    [workspaceId, id, state, content],
  );
  await appendAudit(tx, {
    workspaceId,
    botId: item.bot_id,
    actor: { type: "device", id: deviceId },
    action: `${table}.${state}`,
    target: `${table}:${id}`,
    purpose: "decision",
    result: "succeeded",
  });
  return result;
}
