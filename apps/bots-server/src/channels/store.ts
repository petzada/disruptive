/**
 * Persistência de canais, membros, mensagens do dono no canal e decisões de roteamento (spec M4-07 §[4.7.1], #301).
 *
 * - Um canal tem a sua conversa (`conversation.kind = 'channel'`, `bot_id` nulo, `channel_id`), criada na mesma
 *   transação.
 * - Membro ativo = `channel_member.removed_at IS NULL` e `bot_project.removed_at IS NULL`. Só membros ativos aparecem,
 *   são candidatos e recebem turnos. O vínculo com o projeto do canal é garantido pela FK composta.
 * - Tudo é escopado pelo workspace da autenticação; ids de outro workspace se comportam como inexistentes.
 */
import type { BotChannel } from "../../../../packages/contracts/src/bots/channels.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import type { ChannelCandidate, RouterHistoryLine, RoutingDecision } from "./mentions.ts";

const UNIQUE_VIOLATION = "23505";

interface ChannelRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  conversation_id: string;
  name: string;
  topic: string;
  paused_at: Date | string | null;
  bot_streak: number;
  archived_at: Date | string | null;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface MemberRow extends Record<string, unknown> {
  channel_id: string;
  bot_id: string;
  reads_all: boolean;
}

const CHANNEL_COLUMNS =
  "id, project_id, conversation_id, name, topic, paused_at, bot_streak, archived_at, version, created_at, updated_at";

export type ChannelMutationError = "not_found" | "invalid_input" | "conflict" | "forbidden";

function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function sqlState(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}

/** Condição SQL de membro ativo, com `cm` = `channel_member` e `bp` = `bot_project`. */
export const ACTIVE_MEMBER_JOIN = `JOIN bot_project bp
         ON bp.workspace_id = cm.workspace_id AND bp.bot_id = cm.bot_id AND bp.project_id = cm.project_id
        AND bp.removed_at IS NULL`;

async function activeMembers(
  sql: SqlExecutor,
  workspaceId: string,
  channelIds: readonly string[],
): Promise<Map<string, { botId: string; readsAll: boolean }[]>> {
  const byChannel = new Map<string, { botId: string; readsAll: boolean }[]>();
  if (channelIds.length === 0) return byChannel;
  const rows = await sql.query<MemberRow>(
    `SELECT cm.channel_id, cm.bot_id, cm.reads_all
       FROM channel_member cm
       ${ACTIVE_MEMBER_JOIN}
      WHERE cm.workspace_id = $1 AND cm.channel_id = ANY($2::uuid[]) AND cm.removed_at IS NULL
      ORDER BY cm.added_at ASC, cm.bot_id ASC`,
    [workspaceId, channelIds],
  );
  for (const row of rows) {
    const list = byChannel.get(row.channel_id) ?? [];
    list.push({ botId: row.bot_id, readsAll: row.reads_all });
    byChannel.set(row.channel_id, list);
  }
  return byChannel;
}

async function hydrate(sql: SqlExecutor, workspaceId: string, rows: readonly ChannelRow[]): Promise<BotChannel[]> {
  const members = await activeMembers(
    sql,
    workspaceId,
    rows.map((r) => r.id),
  );
  return rows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    conversationId: row.conversation_id,
    name: row.name,
    topic: row.topic,
    members: members.get(row.id) ?? [],
    ...(row.paused_at === null ? {} : { pausedAt: toIso(row.paused_at) }),
    ...(row.archived_at === null ? {} : { archivedAt: toIso(row.archived_at) }),
    version: row.version,
    updatedAt: toIso(row.updated_at),
  }));
}

async function one(sql: SqlExecutor, workspaceId: string, row: ChannelRow): Promise<BotChannel> {
  const [view] = await hydrate(sql, workspaceId, [row]);
  if (view === undefined) throw new Error("channel_view");
  return view;
}

export async function getChannel(sql: SqlExecutor, workspaceId: string, id: string): Promise<BotChannel | undefined> {
  const [row] = await sql.query<ChannelRow>(
    `SELECT ${CHANNEL_COLUMNS} FROM channel WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, id],
  );
  return row ? one(sql, workspaceId, row) : undefined;
}

/** Canais do projeto em ordem de criação. Projeto inexistente (ou de outro workspace) é `not_found`. */
export async function listChannels(
  sql: SqlExecutor,
  workspaceId: string,
  projectId: string,
  options: { includeArchived: boolean; after?: string; limit: number },
): Promise<{ items: BotChannel[]; hasMore: boolean } | "not_found" | "invalid_input"> {
  const [project] = await sql.query("SELECT 1 FROM project WHERE workspace_id = $1 AND id = $2", [
    workspaceId,
    projectId,
  ]);
  if (!project) return "not_found";
  const params: unknown[] = [workspaceId, projectId];
  const clauses = ["workspace_id = $1", "project_id = $2"];
  if (!options.includeArchived) clauses.push("archived_at IS NULL");
  if (options.after !== undefined) {
    const [cursor] = await sql.query<{ created_at: Date | string; id: string }>(
      "SELECT created_at, id FROM channel WHERE workspace_id = $1 AND project_id = $2 AND id = $3",
      [workspaceId, projectId, options.after],
    );
    if (!cursor) return "invalid_input";
    params.push(cursor.created_at, cursor.id);
    clauses.push(`(created_at, id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(options.limit + 1);
  const rows = await sql.query<ChannelRow>(
    `SELECT ${CHANNEL_COLUMNS} FROM channel WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ASC, id ASC LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.length > options.limit;
  return { items: await hydrate(sql, workspaceId, hasMore ? rows.slice(0, options.limit) : rows), hasMore };
}

/** O bot está vinculado (ativo) ao projeto. Trava o vínculo até o fim da transação. */
async function botActiveInProject(tx: SqlExecutor, workspaceId: string, botId: string, projectId: string) {
  const [row] = await tx.query(
    `SELECT 1 FROM bot_project
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND removed_at IS NULL
      FOR SHARE`,
    [workspaceId, botId, projectId],
  );
  return row !== undefined;
}

/**
 * Cria o canal, a conversa do canal e os membros numa transação. Só bots ativos no projeto (senão `forbidden`); projeto
 * arquivado ou nome repetido entre os canais ativos do projeto é `conflict`.
 */
export async function createChannel(
  tx: SqlExecutor,
  workspaceId: string,
  projectId: string,
  input: { name: string; topic?: string; members: readonly { botId: string; readsAll?: boolean }[] },
): Promise<BotChannel | ChannelMutationError> {
  const [project] = await tx.query<{ archived_at: Date | string | null }>(
    "SELECT archived_at FROM project WHERE workspace_id = $1 AND id = $2 FOR SHARE",
    [workspaceId, projectId],
  );
  if (!project) return "not_found";
  if (project.archived_at !== null) return "conflict";

  const members = input.members.map((m) => ({ botId: m.botId.toLowerCase(), readsAll: m.readsAll === true }));
  if (new Set(members.map((m) => m.botId)).size !== members.length) return "invalid_input";
  for (const member of members) {
    if (!(await botActiveInProject(tx, workspaceId, member.botId, projectId))) return "forbidden";
  }

  const channelId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  let row: ChannelRow | undefined;
  // A conversa entra no mesmo ponto de salvamento: um nome repetido desfaz as duas linhas.
  await tx.exec("SAVEPOINT channel_create");
  try {
    await tx.query(
      `INSERT INTO conversation (id, workspace_id, kind, bot_id, project_id, channel_id)
       VALUES ($1, $2, 'channel', NULL, $3, $4)`,
      [conversationId, workspaceId, projectId, channelId],
    );
    [row] = await tx.query<ChannelRow>(
      `INSERT INTO channel (id, workspace_id, project_id, conversation_id, name, topic)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${CHANNEL_COLUMNS}`,
      [channelId, workspaceId, projectId, conversationId, input.name.trim(), input.topic ?? ""],
    );
    await tx.exec("RELEASE SAVEPOINT channel_create");
  } catch (error) {
    await tx.exec("ROLLBACK TO SAVEPOINT channel_create");
    if (sqlState(error) === UNIQUE_VIOLATION) return "conflict";
    throw error;
  }
  if (row === undefined) throw new Error("channel_insert");
  for (const member of members) {
    await tx.query(
      `INSERT INTO channel_member (workspace_id, channel_id, bot_id, project_id, reads_all)
       VALUES ($1, $2, $3, $4, $5)`,
      [workspaceId, channelId, member.botId, projectId, member.readsAll],
    );
  }
  return one(tx, workspaceId, row);
}

async function lockChannel(tx: SqlExecutor, workspaceId: string, id: string): Promise<ChannelRow | undefined> {
  const [row] = await tx.query<ChannelRow>(
    `SELECT ${CHANNEL_COLUMNS} FROM channel WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
    [workspaceId, id],
  );
  return row;
}

async function bump(tx: SqlExecutor, workspaceId: string, id: string, set = ""): Promise<ChannelRow> {
  const [row] = await tx.query<ChannelRow>(
    `UPDATE channel SET ${set}version = version + 1, updated_at = now()
      WHERE workspace_id = $1 AND id = $2 RETURNING ${CHANNEL_COLUMNS}`,
    [workspaceId, id],
  );
  if (!row) throw new Error("channel_update");
  return row;
}

/** Renomeia ou muda a descrição. `version` diferente da atual ou canal arquivado é `conflict`. */
export async function patchChannel(
  tx: SqlExecutor,
  workspaceId: string,
  id: string,
  patch: { version: number; name?: string; topic?: string },
): Promise<BotChannel | ChannelMutationError> {
  const current = await lockChannel(tx, workspaceId, id);
  if (!current) return "not_found";
  if (current.archived_at !== null || current.version !== patch.version) return "conflict";
  let row: ChannelRow | undefined;
  await tx.exec("SAVEPOINT channel_patch");
  try {
    [row] = await tx.query<ChannelRow>(
      `UPDATE channel SET name = $3, topic = $4, version = version + 1, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 RETURNING ${CHANNEL_COLUMNS}`,
      [workspaceId, id, patch.name?.trim() ?? current.name, patch.topic ?? current.topic],
    );
    await tx.exec("RELEASE SAVEPOINT channel_patch");
  } catch (error) {
    await tx.exec("ROLLBACK TO SAVEPOINT channel_patch");
    if (sqlState(error) === UNIQUE_VIOLATION) return "conflict";
    throw error;
  }
  if (!row) throw new Error("channel_patch");
  return one(tx, workspaceId, row);
}

/** Turnos ainda em aberto de um bot (ou de todos) na conversa do canal: interrompidos depois do commit. */
async function openRuns(tx: SqlExecutor, workspaceId: string, conversationId: string, botId?: string) {
  const rows = await tx.query<{ run_id: string }>(
    `SELECT run_id FROM bot_turn
      WHERE workspace_id = $1 AND conversation_id = $2 AND state IN ('queued', 'running')
        AND ($3::uuid IS NULL OR bot_id = $3)
      ORDER BY position`,
    [workspaceId, conversationId, botId ?? null],
  );
  return rows.map((r) => r.run_id);
}

/** Arquiva o canal: some da lista padrão, não aceita mensagens e os turnos em aberto são interrompidos. */
export async function archiveChannel(
  tx: SqlExecutor,
  workspaceId: string,
  id: string,
): Promise<{ channel: BotChannel; interruptRunIds: string[] } | ChannelMutationError> {
  const current = await lockChannel(tx, workspaceId, id);
  if (!current) return "not_found";
  if (current.archived_at !== null) return "conflict";
  const row = await bump(tx, workspaceId, id, "archived_at = now(), ");
  return {
    channel: await one(tx, workspaceId, row),
    interruptRunIds: await openRuns(tx, workspaceId, current.conversation_id),
  };
}

/** Adiciona (ou reativa) um membro, ou muda o "lê tudo". O bot precisa estar ativo no projeto do canal. */
export async function putMember(
  tx: SqlExecutor,
  workspaceId: string,
  id: string,
  botId: string,
  readsAll: boolean,
): Promise<{ channel: BotChannel; added: boolean } | ChannelMutationError> {
  const current = await lockChannel(tx, workspaceId, id);
  if (!current) return "not_found";
  if (current.archived_at !== null) return "conflict";
  if (!(await botActiveInProject(tx, workspaceId, botId, current.project_id))) return "forbidden";
  const [previous] = await tx.query<{ removed_at: Date | string | null }>(
    "SELECT removed_at FROM channel_member WHERE workspace_id = $1 AND channel_id = $2 AND bot_id = $3 FOR UPDATE",
    [workspaceId, id, botId],
  );
  await tx.query(
    `INSERT INTO channel_member (workspace_id, channel_id, bot_id, project_id, reads_all)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT ON CONSTRAINT channel_member_pkey DO UPDATE
       SET reads_all = EXCLUDED.reads_all,
           added_at = CASE WHEN channel_member.removed_at IS NULL THEN channel_member.added_at ELSE now() END,
           removed_at = NULL`,
    [workspaceId, id, botId, current.project_id, readsAll],
  );
  const row = await bump(tx, workspaceId, id);
  return { channel: await one(tx, workspaceId, row), added: previous === undefined || previous.removed_at !== null };
}

/** Remove um membro: ele deixa de ser candidato e os turnos dele no canal são interrompidos. */
export async function removeMember(
  tx: SqlExecutor,
  workspaceId: string,
  id: string,
  botId: string,
): Promise<{ channel: BotChannel; interruptRunIds: string[] } | ChannelMutationError> {
  const current = await lockChannel(tx, workspaceId, id);
  if (!current) return "not_found";
  const removed = await tx.query(
    `UPDATE channel_member SET removed_at = now()
      WHERE workspace_id = $1 AND channel_id = $2 AND bot_id = $3 AND removed_at IS NULL
      RETURNING bot_id`,
    [workspaceId, id, botId],
  );
  if (removed.length === 0) return "not_found";
  const row = await bump(tx, workspaceId, id);
  return {
    channel: await one(tx, workspaceId, row),
    interruptRunIds: await openRuns(tx, workspaceId, current.conversation_id, botId),
  };
}

/** Tira a pausa do freio e zera a contagem. Sem pausa, devolve o canal como está (`changed: false`). */
export async function resumeChannel(
  tx: SqlExecutor,
  workspaceId: string,
  id: string,
): Promise<{ channel: BotChannel; changed: boolean } | ChannelMutationError> {
  const current = await lockChannel(tx, workspaceId, id);
  if (!current) return "not_found";
  if (current.archived_at !== null) return "conflict";
  if (current.paused_at === null) return { channel: await one(tx, workspaceId, current), changed: false };
  const row = await bump(tx, workspaceId, id, "paused_at = NULL, bot_streak = 0, ");
  return { channel: await one(tx, workspaceId, row), changed: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Mensagens e roteamento

export interface ChannelScope {
  readonly channelId: string;
  readonly projectId: string;
  readonly conversationId: string;
  readonly name: string;
  readonly topic: string;
}

/** Membros ativos do canal com nome e descrição (candidatos do roteador e das menções). */
export async function channelCandidates(
  sql: SqlExecutor,
  workspaceId: string,
  channelId: string,
): Promise<ChannelCandidate[]> {
  const rows = await sql.query<{ bot_id: string; name: string; description: string }>(
    `SELECT cm.bot_id, b.name, b.description
       FROM channel_member cm
       ${ACTIVE_MEMBER_JOIN}
       JOIN bot b ON b.workspace_id = cm.workspace_id AND b.id = cm.bot_id
      WHERE cm.workspace_id = $1 AND cm.channel_id = $2 AND cm.removed_at IS NULL
      ORDER BY cm.added_at ASC, cm.bot_id ASC`,
    [workspaceId, channelId],
  );
  return rows.map((r) => ({ botId: r.bot_id, name: r.name, description: r.description }));
}

/** O canal de uma conversa, ou `undefined` quando a conversa não é de canal (ou é de outro workspace). */
export async function channelOfConversation(
  sql: SqlExecutor,
  workspaceId: string,
  conversationId: string,
): Promise<(ChannelScope & { archived: boolean; paused: boolean }) | undefined> {
  const [row] = await sql.query<ChannelRow>(
    `SELECT ${CHANNEL_COLUMNS} FROM channel WHERE workspace_id = $1 AND conversation_id = $2`,
    [workspaceId, conversationId],
  );
  if (!row) return undefined;
  return {
    channelId: row.id,
    projectId: row.project_id,
    conversationId: row.conversation_id,
    name: row.name,
    topic: row.topic,
    archived: row.archived_at !== null,
    paused: row.paused_at !== null,
  };
}

export type PersistChannelMessageResult =
  | {
      readonly ok: true;
      readonly duplicate: boolean;
      readonly messageId: string;
      /** O texto gravado (num reenvio, o da primeira vez). */
      readonly text: string;
      readonly channel: ChannelScope;
      /** Decisão já gravada (reenvio). Ausente: ainda falta rotear. */
      readonly decision?: RoutingDecision;
    }
  | { readonly ok: false; readonly reason: "not_found" | "archived" | "parent_not_found" | "nested_thread" };

/**
 * Grava a mensagem do dono no canal, antes de qualquer turno. Deduplica por `clientMessageId`; zera a contagem do
 * freio (a pausa só sai com `POST /channels/:id/resume`); grava `message.created` na mesma transação.
 */
export async function persistChannelOwnerMessage(
  client: SqlClient,
  input: {
    workspaceId: string;
    conversationId: string;
    clientMessageId: string;
    text: string;
    parentId?: string;
  },
): Promise<PersistChannelMessageResult> {
  return client.transaction(async (tx) => {
    const [row] = await tx.query<ChannelRow>(
      `SELECT ${CHANNEL_COLUMNS} FROM channel WHERE workspace_id = $1 AND conversation_id = $2 FOR UPDATE`,
      [input.workspaceId, input.conversationId],
    );
    if (!row) return { ok: false, reason: "not_found" };
    const channel: ChannelScope = {
      channelId: row.id,
      projectId: row.project_id,
      conversationId: row.conversation_id,
      name: row.name,
      topic: row.topic,
    };
    const [existing] = await tx.query<{ id: string; text: string }>(
      `SELECT id, text FROM message WHERE workspace_id = $1 AND conversation_id = $2 AND client_message_id = $3`,
      [input.workspaceId, input.conversationId, input.clientMessageId],
    );
    if (existing) {
      const decision = await getDecision(tx, input.workspaceId, existing.id);
      return {
        ok: true,
        duplicate: true,
        messageId: existing.id,
        text: existing.text,
        channel,
        ...(decision ? { decision } : {}),
      };
    }
    if (row.archived_at !== null) return { ok: false, reason: "archived" };
    if (input.parentId !== undefined) {
      const [parent] = await tx.query<{ parent_id: string | null }>(
        "SELECT parent_id FROM message WHERE workspace_id = $1 AND conversation_id = $2 AND id = $3",
        [input.workspaceId, input.conversationId, input.parentId],
      );
      if (!parent) return { ok: false, reason: "parent_not_found" };
      if (parent.parent_id !== null) return { ok: false, reason: "nested_thread" };
    }
    const [inserted] = await tx.query<{ id: string }>(
      `INSERT INTO message (workspace_id, conversation_id, parent_id, role, text, client_message_id)
       VALUES ($1, $2, $3, 'owner', $4, $5) RETURNING id`,
      [input.workspaceId, input.conversationId, input.parentId ?? null, input.text, input.clientMessageId],
    );
    if (!inserted) throw new Error("message_insert");
    await tx.query("UPDATE channel SET bot_streak = 0 WHERE workspace_id = $1 AND id = $2", [
      input.workspaceId,
      row.id,
    ]);
    await tx.query("UPDATE conversation SET updated_at = now() WHERE workspace_id = $1 AND id = $2", [
      input.workspaceId,
      input.conversationId,
    ]);
    await appendEvent(tx, input.workspaceId, "message.created", {
      conversationId: input.conversationId,
      messageId: inserted.id,
    });
    return { ok: true, duplicate: false, messageId: inserted.id, text: input.text, channel };
  });
}

export async function getDecision(
  sql: SqlExecutor,
  workspaceId: string,
  messageId: string,
): Promise<RoutingDecision | undefined> {
  const [row] = await sql.query<{
    strategy: RoutingDecision["strategy"];
    bot_ids: string[];
    latency_ms: number | null;
    error_code: string | null;
  }>(
    "SELECT strategy, bot_ids, latency_ms, error_code FROM router_decision WHERE workspace_id = $1 AND message_id = $2",
    [workspaceId, messageId],
  );
  if (!row) return undefined;
  return {
    strategy: row.strategy,
    botIds: row.bot_ids.map((id) => id.toLowerCase()),
    ...(row.latency_ms === null ? {} : { latencyMs: row.latency_ms }),
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
  };
}

/** Decisão do roteador de uma mensagem de um canal (`GET /channels/:id/routing/:messageId`). */
export async function getChannelDecision(
  sql: SqlExecutor,
  workspaceId: string,
  channelId: string,
  messageId: string,
): Promise<RoutingDecision | undefined> {
  const [row] = await sql.query(
    "SELECT 1 FROM router_decision WHERE workspace_id = $1 AND channel_id = $2 AND message_id = $3",
    [workspaceId, channelId, messageId],
  );
  return row ? getDecision(sql, workspaceId, messageId) : undefined;
}

/**
 * Grava a decisão da mensagem uma única vez, com latência, tokens e código de erro, e emite `router.decided` na
 * transação de quem chama. Numa corrida, vale a primeira (devolvida) e só ela emite o evento. `created`: esta chamada
 * gravou (quem chama avisa os assinantes depois do commit).
 */
export async function recordDecision(
  tx: SqlExecutor,
  input: {
    workspaceId: string;
    channelId: string;
    conversationId: string;
    messageId: string;
    decision: RoutingDecision;
  },
): Promise<{ decision: RoutingDecision; created: boolean }> {
  const [inserted] = await tx.query<{ id: string }>(
    `INSERT INTO router_decision (workspace_id, channel_id, conversation_id, message_id, strategy, bot_ids, latency_ms,
                                  input_tokens, output_tokens, error_code)
     VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7, $8, $9, $10)
     ON CONFLICT ON CONSTRAINT router_decision_message_key DO NOTHING
     RETURNING id`,
    [
      input.workspaceId,
      input.channelId,
      input.conversationId,
      input.messageId,
      input.decision.strategy,
      input.decision.botIds,
      input.decision.latencyMs ?? null,
      input.decision.inputTokens ?? null,
      input.decision.outputTokens ?? null,
      input.decision.errorCode ?? null,
    ],
  );
  if (inserted) {
    await appendEvent(tx, input.workspaceId, "router.decided", {
      channelId: input.channelId,
      messageId: input.messageId,
      strategy: input.decision.strategy,
      botIds: [...input.decision.botIds],
    });
  }
  const decision = (await getDecision(tx, input.workspaceId, input.messageId)) ?? input.decision;
  return { decision, created: inserted !== undefined };
}

/** Mensagens anteriores que vão ao roteador (spec M4-07 §Regras de segurança 6). */
export const ROUTER_HISTORY_LIMIT = 20;

/**
 * Mensagens anteriores do canal para o roteador: as {@link ROUTER_HISTORY_LIMIT} mais recentes antes de `messageId`,
 * da mais antiga para a mais nova, com o autor (`dono` ou o nome do bot). Só texto: nada de memória nem instruções.
 */
export async function routerHistory(
  sql: SqlExecutor,
  workspaceId: string,
  conversationId: string,
  messageId: string,
): Promise<RouterHistoryLine[]> {
  const rows = await sql.query<{ role: string; text: string; author_name: string | null }>(
    `SELECT m.role, m.text, b.name AS author_name
       FROM message m
       LEFT JOIN bot b ON b.workspace_id = m.workspace_id AND b.id = m.author_bot_id
       JOIN message t ON t.workspace_id = m.workspace_id AND t.conversation_id = m.conversation_id AND t.id = $3
      WHERE m.workspace_id = $1 AND m.conversation_id = $2 AND m.role IN ('owner', 'bot')
        AND (m.created_at, m.id) < (t.created_at, t.id)
      ORDER BY m.created_at DESC, m.id DESC LIMIT ${ROUTER_HISTORY_LIMIT}`,
    [workspaceId, conversationId, messageId],
  );
  return rows.reverse().map((r) => ({
    author: r.role === "owner" ? "dono" : (r.author_name ?? "bot"),
    text: r.text,
  }));
}
