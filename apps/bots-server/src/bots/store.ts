/**
 * Persistência de bots, DMs, mensagens, respostas em thread e chaves de idempotência (spec M2-05, issue #168).
 * Padrões de abertura idempotente de DM e mensagens/threads adaptados de agentes.chat (`dms.ts`, `messages.ts`,
 * `threads.ts`) ao schema multi-workspace do disruptive.
 */
import { createHash } from "node:crypto";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import type { BotStatus, Brain, BrainKind, Face } from "../db/schema.ts";
import { appendEvent } from "../events/log.ts";

export interface BotFallbackView {
  kind: BrainKind;
  model: string;
  authorized: boolean;
}

export interface BotView {
  id: string;
  name: string;
  face: Face;
  description: string;
  instructions: string;
  brain: Brain;
  fallback?: BotFallbackView;
  status: BotStatus;
}

export interface BotCreateInput {
  name: string;
  face: Face;
  description: string;
  instructions: string;
  brain: Brain;
  fallback: BotFallbackView | null;
}

export interface BotPatchInput {
  name?: string;
  face?: Face;
  description?: string;
  instructions?: string;
  brain?: Brain;
  fallback?: BotFallbackView | null;
}

export interface ConversationMessageView {
  id: string;
  conversationId: string;
  parentId?: string;
  role: "owner" | "bot" | "tool";
  text: string;
  createdAt: string;
  runId?: string;
  source?: string;
  untrusted?: boolean;
  /** Canais (#301): o bot que escreveu a mensagem. */
  authorBotId?: string;
}

export interface ConversationScope {
  conversationId: string;
  workspaceId: string;
  botId: string;
  projectId: string;
  botName: string;
  botInstructions: string;
  botBrain: Brain;
  botFallback: BotFallbackView | null;
  projectName: string;
  projectPersonal: boolean;
}

export interface RunRowView {
  id: string;
  conversationId: string;
  sessionId: string;
  state: "queued" | "running" | "waiting" | "completed" | "failed" | "interrupted";
  lastSeq: number;
  /** Só em `failed` resolvível pelo dono (#350). */
  failure?: "login_required";
}

interface BotRow extends Record<string, unknown> {
  id: string;
  name: string;
  face: Face;
  description: string;
  instructions: string;
  brain: Brain;
  fallback: Brain | null;
  fallback_authorized: boolean;
  status: BotStatus;
  created_at: Date | string;
}

interface MessageRow extends Record<string, unknown> {
  id: string;
  conversation_id: string;
  parent_id: string | null;
  role: "owner" | "bot" | "tool";
  text: string;
  run_id: string | null;
  source: string | null;
  untrusted: boolean;
  author_bot_id: string | null;
  created_at: Date | string;
}

const UNIQUE_VIOLATION = "23505";

function sqlState(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}

function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function toBotView(row: BotRow): BotView {
  const view: BotView = {
    id: row.id,
    name: row.name,
    face: row.face,
    description: row.description,
    instructions: row.instructions,
    brain: row.brain,
    status: row.status,
  };
  if (row.fallback !== null) {
    view.fallback = {
      kind: row.fallback.kind,
      model: row.fallback.model,
      authorized: row.fallback_authorized === true,
    };
  }
  return view;
}

function toMessageView(row: MessageRow): ConversationMessageView {
  const view: ConversationMessageView = {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    text: row.text,
    createdAt: toIso(row.created_at),
  };
  if (row.parent_id !== null) view.parentId = row.parent_id;
  if (row.run_id !== null) view.runId = row.run_id;
  if (row.source !== null) view.source = row.source;
  if (row.untrusted) view.untrusted = true;
  if (row.author_bot_id !== null) view.authorBotId = row.author_bot_id;
  return view;
}

const BOT_COLUMNS =
  "id, name, face, description, instructions, brain, fallback, fallback_authorized, status, created_at";

export async function listBots(
  sql: SqlExecutor,
  workspaceId: string,
  afterId: string | undefined,
  limit: number,
): Promise<{ items: BotView[]; hasMore: boolean } | null> {
  let cursor: { created_at: Date | string; id: string } | undefined;
  if (afterId !== undefined) {
    [cursor] = await sql.query<{ created_at: Date | string; id: string }>(
      "SELECT created_at, id FROM bot WHERE workspace_id = $1 AND id = $2",
      [workspaceId, afterId],
    );
    if (cursor === undefined) return null;
  }
  const rows =
    cursor === undefined
      ? await sql.query<BotRow>(
          `SELECT ${BOT_COLUMNS} FROM bot
            WHERE workspace_id = $1
            ORDER BY created_at ASC, id ASC
            LIMIT $2`,
          [workspaceId, limit + 1],
        )
      : await sql.query<BotRow>(
          `SELECT ${BOT_COLUMNS} FROM bot
            WHERE workspace_id = $1 AND (created_at, id) > ($2, $3)
            ORDER BY created_at ASC, id ASC
            LIMIT $4`,
          [workspaceId, cursor.created_at, cursor.id, limit + 1],
        );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { items: page.map(toBotView), hasMore };
}

export async function getBot(sql: SqlExecutor, workspaceId: string, botId: string): Promise<BotView | undefined> {
  const [row] = await sql.query<BotRow>(`SELECT ${BOT_COLUMNS} FROM bot WHERE workspace_id = $1 AND id = $2`, [
    workspaceId,
    botId,
  ]);
  return row ? toBotView(row) : undefined;
}

export type CreateBotResult =
  | { readonly ok: true; readonly bot: BotView; readonly conversationId: string; readonly projectId: string }
  | { readonly ok: false; readonly reason: "duplicate_name" | "missing_personal_project" };

/**
 * Cria o bot, vincula ao projeto Pessoal, abre a DM em Pessoal e registra `bot.changed` numa transação única.
 * Nome repetido no mesmo workspace falha sem efeito parcial.
 */
export async function createBotWithPersonalDm(
  client: SqlClient,
  workspaceId: string,
  input: BotCreateInput,
): Promise<CreateBotResult> {
  return client.transaction(async (tx) => {
    const [personal] = await tx.query<{ id: string }>(
      "SELECT id FROM project WHERE workspace_id = $1 AND personal = true LIMIT 1",
      [workspaceId],
    );
    if (personal === undefined) return { ok: false, reason: "missing_personal_project" };

    const fallbackJson =
      input.fallback === null ? null : JSON.stringify({ kind: input.fallback.kind, model: input.fallback.model });
    const fallbackAuthorized = input.fallback !== null && input.fallback.authorized === true;

    const [row] = await tx.query<BotRow>(
      `INSERT INTO bot (workspace_id, name, face, description, instructions, brain, fallback, fallback_authorized, status)
       VALUES ($1, $2, $3::text::jsonb, $4, $5, $6::text::jsonb, $7::text::jsonb, $8, 'stopped')
       ON CONFLICT ON CONSTRAINT bot_workspace_id_name_key DO NOTHING
       RETURNING ${BOT_COLUMNS}`,
      [
        workspaceId,
        input.name,
        JSON.stringify(input.face),
        input.description,
        input.instructions,
        JSON.stringify(input.brain),
        fallbackJson,
        fallbackAuthorized,
      ],
    );
    if (row === undefined) return { ok: false, reason: "duplicate_name" };

    await tx.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
      workspaceId,
      row.id,
      personal.id,
    ]);
    const [conv] = await tx.query<{ id: string }>(
      `INSERT INTO conversation (workspace_id, kind, bot_id, project_id)
       VALUES ($1, 'dm', $2, $3)
       RETURNING id`,
      [workspaceId, row.id, personal.id],
    );
    if (conv === undefined) throw new Error("conversation_insert");
    await appendEvent(tx, workspaceId, "bot.changed", { botId: row.id, status: row.status });
    return { ok: true, bot: toBotView(row), conversationId: conv.id, projectId: personal.id };
  });
}

export type PatchBotResult =
  | { readonly ok: true; readonly bot: BotView }
  | { readonly ok: false; readonly reason: "not_found" | "duplicate_name" };

export async function patchBot(
  client: SqlClient,
  workspaceId: string,
  botId: string,
  patch: BotPatchInput,
): Promise<PatchBotResult> {
  return client.transaction(async (tx) => {
    const [existing] = await tx.query<BotRow>(
      `SELECT ${BOT_COLUMNS} FROM bot WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
      [workspaceId, botId],
    );
    if (existing === undefined) return { ok: false, reason: "not_found" };

    const nextName = patch.name ?? existing.name;
    const nextFace = patch.face ?? existing.face;
    const nextDescription = patch.description ?? existing.description;
    const nextInstructions = patch.instructions ?? existing.instructions;
    const nextBrain = patch.brain ?? existing.brain;
    const nextFallback =
      patch.fallback === undefined
        ? existing.fallback
        : patch.fallback === null
          ? null
          : { kind: patch.fallback.kind, model: patch.fallback.model };
    const nextFallbackAuthorized =
      patch.fallback === undefined
        ? existing.fallback_authorized
        : patch.fallback !== null && patch.fallback.authorized === true;

    const instructionsChanged = patch.instructions !== undefined && patch.instructions !== existing.instructions;

    let updated: BotRow | undefined;
    await tx.exec("SAVEPOINT bot_patch_update");
    try {
      [updated] = await tx.query<BotRow>(
        `UPDATE bot
            SET name = $3,
                face = $4::text::jsonb,
                description = $5,
                instructions = $6,
                instructions_version = CASE WHEN $10 THEN instructions_version + 1 ELSE instructions_version END,
                brain = $7::text::jsonb,
                fallback = $8::text::jsonb,
                fallback_authorized = $9,
                updated_at = now()
          WHERE workspace_id = $1 AND id = $2
          RETURNING ${BOT_COLUMNS}`,
        [
          workspaceId,
          botId,
          nextName,
          JSON.stringify(nextFace),
          nextDescription,
          nextInstructions,
          JSON.stringify(nextBrain),
          nextFallback === null ? null : JSON.stringify(nextFallback),
          nextFallbackAuthorized,
          instructionsChanged,
        ],
      );
      await tx.exec("RELEASE SAVEPOINT bot_patch_update");
    } catch (error) {
      await tx.exec("ROLLBACK TO SAVEPOINT bot_patch_update");
      if (sqlState(error) === UNIQUE_VIOLATION) return { ok: false, reason: "duplicate_name" };
      throw error;
    }
    if (updated === undefined) return { ok: false, reason: "not_found" };
    await appendEvent(tx, workspaceId, "bot.changed", { botId: updated.id, status: updated.status });
    return { ok: true, bot: toBotView(updated) };
  });
}

export async function setBotStatus(
  client: SqlClient,
  workspaceId: string,
  botId: string,
  status: BotStatus,
): Promise<BotView | undefined> {
  return client.transaction(async (tx) => {
    const [updated] = await tx.query<BotRow>(
      `UPDATE bot SET status = $3, updated_at = now()
        WHERE workspace_id = $1 AND id = $2
        RETURNING ${BOT_COLUMNS}`,
      [workspaceId, botId, status],
    );
    if (updated === undefined) return undefined;
    await appendEvent(tx, workspaceId, "bot.changed", { botId: updated.id, status: updated.status });
    return toBotView(updated);
  });
}

export type OpenDmResult =
  | { readonly ok: true; readonly conversationId: string; readonly projectId: string; readonly created: boolean }
  | { readonly ok: false; readonly reason: "bot_not_found" | "project_not_found" | "bot_not_in_project" };

/**
 * Abre ou retorna a DM do bot no projeto informado (padrão: projeto Pessoal).
 * Idempotente e seguro contra corrida via `ON CONFLICT ON CONSTRAINT conversation_dm_scope_key`.
 */
export async function openBotDm(
  client: SqlClient,
  workspaceId: string,
  botId: string,
  projectId: string | undefined,
): Promise<OpenDmResult> {
  return client.transaction(async (tx) => {
    const [botRow] = await tx.query<{ id: string }>("SELECT id FROM bot WHERE workspace_id = $1 AND id = $2", [
      workspaceId,
      botId,
    ]);
    if (botRow === undefined) return { ok: false, reason: "bot_not_found" };

    const [projRow] =
      projectId === undefined
        ? await tx.query<{ id: string; personal: boolean }>(
            "SELECT id, personal FROM project WHERE workspace_id = $1 AND personal = true LIMIT 1",
            [workspaceId],
          )
        : await tx.query<{ id: string; personal: boolean }>(
            "SELECT id, personal FROM project WHERE workspace_id = $1 AND id = $2",
            [workspaceId, projectId],
          );
    if (projRow === undefined) return { ok: false, reason: "project_not_found" };

    if (projRow.personal) {
      await tx.query(
        `INSERT INTO bot_project (workspace_id, bot_id, project_id, removed_at)
         VALUES ($1, $2, $3, NULL)
         ON CONFLICT (workspace_id, bot_id, project_id) DO UPDATE SET removed_at = NULL`,
        [workspaceId, botId, projRow.id],
      );
    } else {
      const [link] = await tx.query<{ bot_id: string }>(
        "SELECT bot_id FROM bot_project WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND removed_at IS NULL",
        [workspaceId, botId, projRow.id],
      );
      if (link === undefined) return { ok: false, reason: "bot_not_in_project" };
    }

    const [inserted] = await tx.query<{ id: string }>(
      `INSERT INTO conversation (workspace_id, kind, bot_id, project_id)
       VALUES ($1, 'dm', $2, $3)
       ON CONFLICT ON CONSTRAINT conversation_dm_scope_key DO NOTHING
       RETURNING id`,
      [workspaceId, botId, projRow.id],
    );
    if (inserted !== undefined) {
      return { ok: true, conversationId: inserted.id, projectId: projRow.id, created: true };
    }
    const [existing] = await tx.query<{ id: string }>(
      "SELECT id FROM conversation WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND kind = 'dm'",
      [workspaceId, botId, projRow.id],
    );
    if (existing === undefined) throw new Error("conversation_missing");
    return { ok: true, conversationId: existing.id, projectId: projRow.id, created: false };
  });
}

export async function listConversationMessages(
  sql: SqlExecutor,
  workspaceId: string,
  conversationId: string,
  options: {
    parentId?: string;
    after?: { createdAt: string; id: string };
    limit: number;
  },
): Promise<{ items: ConversationMessageView[]; hasMore: boolean } | "not_found"> {
  const [conv] = await sql.query<{ id: string }>("SELECT id FROM conversation WHERE workspace_id = $1 AND id = $2", [
    workspaceId,
    conversationId,
  ]);
  if (conv === undefined) return "not_found";

  const params: unknown[] = [workspaceId, conversationId];
  const clauses = ["workspace_id = $1", "conversation_id = $2"];
  if (options.parentId !== undefined) {
    params.push(options.parentId);
    clauses.push(`parent_id = $${params.length}`);
  }
  if (options.after !== undefined) {
    params.push(options.after.createdAt, options.after.id);
    clauses.push(`(created_at, id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(options.limit + 1);
  const rows = await sql.query<MessageRow>(
    `SELECT id, conversation_id, parent_id, role, text, run_id, source, untrusted, author_bot_id, created_at
       FROM message
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ASC, id ASC
      LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.length > options.limit;
  const page = hasMore ? rows.slice(0, options.limit) : rows;
  return { items: page.map(toMessageView), hasMore };
}

export type PersistOwnerMessageResult =
  | {
      readonly ok: true;
      readonly duplicate: boolean;
      readonly hasTurn: boolean;
      readonly messageId: string;
      readonly runId: string;
      readonly text: string;
      readonly parentId?: string;
      readonly scope: ConversationScope;
    }
  | {
      readonly ok: false;
      readonly reason: "conversation_not_found" | "parent_not_found" | "nested_thread" | "unknown_run";
    };

/**
 * Persiste a mensagem do dono ANTES de enfileirar o turno no `SessionCoordinator`.
 * Deduplica por `(workspace_id, conversation_id, client_message_id)` e grava `message.created` na mesma transação.
 */
export async function persistOwnerMessage(
  client: SqlClient,
  input: {
    workspaceId: string;
    conversationId: string;
    clientMessageId: string;
    text: string;
    parentId?: string;
    replyToRunId?: string;
  },
): Promise<PersistOwnerMessageResult> {
  return client.transaction(async (tx) => {
    const [scopeRow] = await tx.query<{
      conversation_id: string;
      bot_id: string;
      project_id: string;
      bot_name: string;
      bot_instructions: string;
      bot_brain: Brain;
      bot_fallback: Brain | null;
      bot_fallback_authorized: boolean;
      project_name: string;
      project_personal: boolean;
    }>(
      `SELECT c.id AS conversation_id,
              c.bot_id,
              c.project_id,
              b.name AS bot_name,
              b.instructions AS bot_instructions,
              b.brain AS bot_brain,
              b.fallback AS bot_fallback,
              b.fallback_authorized AS bot_fallback_authorized,
              p.name AS project_name,
              p.personal AS project_personal
         FROM conversation c
         JOIN bot b ON b.workspace_id = c.workspace_id AND b.id = c.bot_id
         JOIN project p ON p.workspace_id = c.workspace_id AND p.id = c.project_id
        WHERE c.workspace_id = $1 AND c.id = $2 AND c.kind = 'dm'`,
      [input.workspaceId, input.conversationId],
    );
    if (scopeRow === undefined) return { ok: false, reason: "conversation_not_found" };

    const scope: ConversationScope = {
      conversationId: scopeRow.conversation_id,
      workspaceId: input.workspaceId,
      botId: scopeRow.bot_id,
      projectId: scopeRow.project_id,
      botName: scopeRow.bot_name,
      botInstructions: scopeRow.bot_instructions,
      botBrain: scopeRow.bot_brain,
      botFallback:
        scopeRow.bot_fallback === null
          ? null
          : {
              kind: scopeRow.bot_fallback.kind,
              model: scopeRow.bot_fallback.model,
              authorized: scopeRow.bot_fallback_authorized === true,
            },
      projectName: scopeRow.project_name,
      projectPersonal: scopeRow.project_personal,
    };

    // Deduplicação por (workspace, conversation, clientMessageId) sob lock da conversa.
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`msg:${input.conversationId}`]);
    const [existing] = await tx.query<{ id: string; run_id: string | null; text: string; parent_id: string | null }>(
      `SELECT id, run_id, text, parent_id FROM message
        WHERE workspace_id = $1 AND conversation_id = $2 AND client_message_id = $3`,
      [input.workspaceId, input.conversationId, input.clientMessageId],
    );
    if (existing !== undefined && existing.run_id !== null) {
      const [turn] = await tx.query<{ run_id: string }>(
        `SELECT run_id FROM bot_turn
          WHERE workspace_id = $1 AND conversation_id = $2 AND (run_id = $3 OR message_id = $4)
          LIMIT 1`,
        [input.workspaceId, input.conversationId, existing.run_id, existing.id],
      );
      return {
        ok: true,
        duplicate: true,
        hasTurn: turn !== undefined,
        messageId: existing.id,
        runId: existing.run_id,
        text: existing.text,
        ...(existing.parent_id !== null ? { parentId: existing.parent_id } : {}),
        scope,
      };
    }

    if (input.parentId !== undefined) {
      const [parent] = await tx.query<{ id: string; parent_id: string | null }>(
        `SELECT id, parent_id FROM message
          WHERE workspace_id = $1 AND conversation_id = $2 AND id = $3`,
        [input.workspaceId, input.conversationId, input.parentId],
      );
      if (parent === undefined) return { ok: false, reason: "parent_not_found" };
      if (parent.parent_id !== null) return { ok: false, reason: "nested_thread" };
    }

    if (input.replyToRunId !== undefined) {
      const [turn] = await tx.query<{ run_id: string }>(
        `SELECT run_id FROM bot_turn
          WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND conversation_id = $4 AND run_id = $5`,
        [input.workspaceId, scope.botId, scope.projectId, input.conversationId, input.replyToRunId],
      );
      if (turn === undefined) return { ok: false, reason: "unknown_run" };
    }

    const runId = crypto.randomUUID();
    const [inserted] = await tx.query<{ id: string }>(
      `INSERT INTO message (workspace_id, conversation_id, parent_id, role, text, client_message_id, run_id)
       VALUES ($1, $2, $3, 'owner', $4, $5, $6)
       RETURNING id`,
      [input.workspaceId, input.conversationId, input.parentId ?? null, input.text, input.clientMessageId, runId],
    );
    if (inserted === undefined) throw new Error("message_insert");

    await tx.query("UPDATE conversation SET updated_at = now() WHERE workspace_id = $1 AND id = $2", [
      input.workspaceId,
      input.conversationId,
    ]);
    await appendEvent(tx, input.workspaceId, "message.created", {
      conversationId: input.conversationId,
      messageId: inserted.id,
      runId,
    });
    return {
      ok: true,
      duplicate: false,
      hasTurn: false,
      messageId: inserted.id,
      runId,
      text: input.text,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      scope,
    };
  });
}

export async function getRunView(
  sql: SqlExecutor,
  workspaceId: string,
  runId: string,
): Promise<RunRowView | undefined> {
  const [row] = await sql.query<{
    run_id: string;
    conversation_id: string;
    session_id: string;
    state: "queued" | "running" | "completed" | "failed" | "interrupted" | "lost";
    last_seq: string | number | null;
    failure: string | null;
  }>(
    `SELECT t.run_id,
            t.conversation_id,
            t.session_id,
            t.state,
            t.failure,
            (SELECT last_seq FROM workspace_event_seq WHERE workspace_id = t.workspace_id) AS last_seq
       FROM bot_turn t
      WHERE t.workspace_id = $1 AND t.run_id = $2`,
    [workspaceId, runId],
  );
  if (row === undefined) return undefined;
  return {
    id: row.run_id,
    conversationId: row.conversation_id,
    sessionId: row.session_id,
    state: row.state === "lost" ? "failed" : row.state,
    lastSeq: row.last_seq == null ? 0 : Number(row.last_seq),
    ...(row.state === "failed" && row.failure === "login_required" ? { failure: "login_required" as const } : {}),
  };
}

export async function runExistsInWorkspace(sql: SqlExecutor, workspaceId: string, runId: string): Promise<boolean> {
  const [row] = await sql.query<{ run_id: string }>(
    "SELECT run_id FROM bot_turn WHERE workspace_id = $1 AND run_id = $2",
    [workspaceId, runId],
  );
  return row !== undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Idempotency-Key

export function hashBody(rawText: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(rawText, "utf8").digest());
}

export type IdempotencyLookup =
  | { readonly kind: "miss" }
  | { readonly kind: "conflict" }
  | { readonly kind: "hit"; readonly status: number; readonly response: Record<string, unknown> };

export async function lookupIdempotency(
  sql: SqlExecutor,
  input: { workspaceId: string; actorKey: string; operation: string; key: string; bodyHash: Uint8Array },
): Promise<IdempotencyLookup> {
  const [row] = await sql.query<{ body_hash: Uint8Array; status: number; response: Record<string, unknown> }>(
    `SELECT body_hash, status, response
       FROM idempotency_key
      WHERE workspace_id = $1 AND actor_key = $2 AND operation = $3 AND key = $4`,
    [input.workspaceId, input.actorKey, input.operation, input.key],
  );
  if (row === undefined) return { kind: "miss" };
  const stored = Buffer.from(row.body_hash);
  if (stored.length !== input.bodyHash.length || !stored.equals(input.bodyHash)) {
    return { kind: "conflict" };
  }
  return { kind: "hit", status: row.status, response: row.response };
}

export async function saveIdempotency(
  sql: SqlExecutor,
  input: {
    workspaceId: string;
    actorKey: string;
    operation: string;
    key: string;
    bodyHash: Uint8Array;
    status: number;
    response: Record<string, unknown>;
  },
): Promise<void> {
  await sql.query(
    `INSERT INTO idempotency_key (workspace_id, actor_key, operation, key, body_hash, status, response)
     VALUES ($1, $2, $3, $4, $5, $6, $7::text::jsonb)
     ON CONFLICT DO NOTHING`,
    [
      input.workspaceId,
      input.actorKey,
      input.operation,
      input.key,
      input.bodyHash,
      input.status,
      JSON.stringify(input.response),
    ],
  );
}
