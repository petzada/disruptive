import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

// Espelho tipado das migrações 0001 a 0009. A migração em SQL é a fonte; um teste confere as colunas.

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({ dataType: () => "bytea" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export type BrainKind = "claude" | "acp" | "api";
export type BotStatus = "starting" | "idle" | "busy" | "waiting" | "stopped" | "failed";
export interface Brain {
  kind: BrainKind;
  model: string;
}
export interface Face {
  color: string;
  accessory: string;
}

export const workspace = pgTable("workspace", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const member = pgTable(
  "member",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id),
    email: text("email").notNull(),
    role: text("role", { enum: ["owner"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("member_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("member_workspace_id_email_key").on(t.workspaceId, t.email),
    uniqueIndex("member_one_owner_idx").on(t.workspaceId).where(sql`role = 'owner'`),
  ],
);

export const project = pgTable(
  "project",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id),
    name: text("name").notNull(),
    personal: boolean("personal").notNull().default(false),
    description: text("description").notNull().default(""),
    context: text("context").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [
    unique("project_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("project_workspace_id_name_key").on(t.workspaceId, t.name),
    uniqueIndex("project_one_personal_idx").on(t.workspaceId).where(sql`personal`),
  ],
);

export const bot = pgTable(
  "bot",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id),
    name: text("name").notNull(),
    face: jsonb("face").$type<Face>().notNull(),
    description: text("description").notNull().default(""),
    instructions: text("instructions").notNull().default(""),
    instructionsVersion: integer("instructions_version").notNull().default(1),
    brain: jsonb("brain").$type<Brain>().notNull(),
    fallback: jsonb("fallback").$type<Brain>(),
    fallbackAuthorized: boolean("fallback_authorized").notNull().default(false),
    status: text("status", { enum: ["starting", "idle", "busy", "waiting", "stopped", "failed"] })
      .notNull()
      .default("stopped"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("bot_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("bot_workspace_id_name_key").on(t.workspaceId, t.name),
  ],
);

export const botProject = pgTable(
  "bot_project",
  {
    workspaceId: uuid("workspace_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    createdAt: createdAt(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: "bot_project_pkey", columns: [t.workspaceId, t.botId, t.projectId] }),
    foreignKey({
      name: "bot_project_bot_fkey",
      columns: [t.workspaceId, t.botId],
      foreignColumns: [bot.workspaceId, bot.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_project_project_fkey",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete("cascade"),
    index("bot_project_project_idx").on(t.workspaceId, t.projectId),
    index("bot_project_active_project_idx").on(t.workspaceId, t.projectId).where(sql`removed_at IS NULL`),
  ],
);

// Concessões de ferramentas por bot e projeto (0018, spec M4-01). Sem linha em `bot_tool_grant`, nada além das
// permissões de git é concedido.
export const botToolGrantSet = pgTable(
  "bot_tool_grant_set",
  {
    workspaceId: uuid("workspace_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    version: integer("version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "bot_tool_grant_set_pkey", columns: [t.workspaceId, t.botId, t.projectId] }),
    foreignKey({
      name: "bot_tool_grant_set_workspace_id_bot_id_project_id_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
  ],
);

export const botToolGrant = pgTable(
  "bot_tool_grant",
  {
    workspaceId: uuid("workspace_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    rule: text("rule").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "bot_tool_grant_pkey", columns: [t.workspaceId, t.botId, t.projectId, t.rule] }),
    foreignKey({
      name: "bot_tool_grant_workspace_id_bot_id_project_id_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botToolGrantSet.workspaceId, botToolGrantSet.botId, botToolGrantSet.projectId],
    }).onDelete("cascade"),
  ],
);

export const device = pgTable(
  "device",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    memberId: uuid("member_id").notNull(),
    label: text("label").notNull(),
    kind: text("kind", { enum: ["desktop", "pwa"] }).notNull(),
    tokenHash: bytea("token_hash").notNull(),
    createdAt: createdAt(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    unique("device_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("device_token_hash_key").on(t.tokenHash),
    foreignKey({
      name: "device_member_fkey",
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete("cascade"),
    index("device_member_idx").on(t.workspaceId, t.memberId),
  ],
);

// Espelho da migração 0001_sessoes_dono.

export const memberCredential = pgTable(
  "member_credential",
  {
    workspaceId: uuid("workspace_id").notNull(),
    memberId: uuid("member_id").notNull(),
    passwordHash: text("password_hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "member_credential_pkey", columns: [t.workspaceId, t.memberId] }),
    foreignKey({
      name: "member_credential_member_fkey",
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete("cascade"),
  ],
);

export const webSession = pgTable(
  "web_session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    memberId: uuid("member_id").notNull(),
    tokenHash: bytea("token_hash").notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    unique("web_session_token_hash_key").on(t.tokenHash),
    foreignKey({
      name: "web_session_member_fkey",
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete("cascade"),
    index("web_session_member_idx").on(t.workspaceId, t.memberId),
    index("web_session_expires_idx").on(t.expiresAt),
  ],
);

// Espelho da migração 0001_tokens_dispositivos.

export const pairingChallenge = pgTable(
  "pairing_challenge",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    memberId: uuid("member_id").notNull(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => webSession.id, { onDelete: "cascade" }),
    codeHash: bytea("code_hash").notNull(),
    failedAttempts: integer("failed_attempts").notNull().default(0),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    deviceId: uuid("device_id"),
  },
  (t) => [
    foreignKey({
      name: "pairing_challenge_member_fkey",
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "pairing_challenge_device_fkey",
      columns: [t.workspaceId, t.deviceId],
      foreignColumns: [device.workspaceId, device.id],
    }).onDelete("cascade"),
    uniqueIndex("pairing_challenge_active_code_idx").on(t.codeHash).where(sql`consumed_at IS NULL`),
    index("pairing_challenge_workspace_idx").on(t.workspaceId, t.expiresAt),
  ],
);

export const eventTicket = pgTable(
  "event_ticket",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    tokenHash: bytea("token_hash").notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [
    unique("event_ticket_token_hash_key").on(t.tokenHash),
    foreignKey({
      name: "event_ticket_device_fkey",
      columns: [t.workspaceId, t.deviceId],
      foreignColumns: [device.workspaceId, device.id],
    }).onDelete("cascade"),
    index("event_ticket_device_idx").on(t.workspaceId, t.deviceId),
    index("event_ticket_expires_idx").on(t.expiresAt),
  ],
);

export const workspaceEventSeq = pgTable("workspace_event_seq", {
  workspaceId: uuid("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
});

export const workspaceEvent = pgTable(
  "workspace_event",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "number" }).notNull(),
    id: uuid("id").notNull().defaultRandom(),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "workspace_event_pkey", columns: [t.workspaceId, t.seq] }),
    unique("workspace_event_id_key").on(t.id),
  ],
);

// 0002 (#164): referência de sessão de CLI por bot, projeto e conversa.
export const botSession = pgTable(
  "bot_session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    slot: smallint("slot").notNull().default(0),
    brainKind: text("brain_kind", { enum: ["claude", "acp", "api"] }).notNull(),
    resumeId: text("resume_id"),
    resumeRunId: uuid("resume_run_id"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("bot_session_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("bot_session_scope_key").on(t.workspaceId, t.botId, t.projectId, t.conversationId, t.slot),
    foreignKey({
      name: "bot_session_bot_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
    index("bot_session_conversation_idx").on(t.workspaceId, t.conversationId),
  ],
);

export const botTurn = pgTable(
  "bot_turn",
  {
    position: bigint("position", { mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
    workspaceId: uuid("workspace_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    runId: uuid("run_id").notNull().unique(),
    messageId: uuid("message_id").notNull(),
    slot: smallint("slot").notNull(),
    sessionId: uuid("session_id").notNull(),
    state: text("state", { enum: ["queued", "running", "completed", "failed", "interrupted", "lost"] })
      .notNull()
      .default("queued"),
    payload: jsonb("payload"),
    // 0026 (#350): motivo tipado da falha, só quando o dono resolve com uma ação.
    failure: text("failure", { enum: ["login_required"] }),
  },
  (t) => [
    unique("bot_turn_message_key").on(t.workspaceId, t.botId, t.projectId, t.conversationId, t.messageId),
    foreignKey({
      name: "bot_turn_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_turn_session_fkey",
      columns: [t.workspaceId, t.sessionId],
      foreignColumns: [botSession.workspaceId, botSession.id],
    }).onDelete("cascade"),
    index("bot_turn_queue_idx")
      .on(t.workspaceId, t.botId, t.projectId, t.conversationId, t.position)
      .where(sql`${t.state} = 'queued'`),
    uniqueIndex("bot_turn_busy_idx").on(t.sessionId).where(sql`${t.state} = 'running'`),
  ],
);

// 0004 (#168): conversas (DM), mensagens, respostas em thread e chaves de idempotência.
export const conversation = pgTable(
  "conversation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    kind: text("kind", { enum: ["dm", "channel"] })
      .notNull()
      .default("dm"),
    // 0024 (#301): nulo nas conversas de canal (`kind = 'channel'`), que levam `channel_id`.
    botId: uuid("bot_id"),
    projectId: uuid("project_id").notNull(),
    channelId: uuid("channel_id"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("conversation_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("conversation_dm_scope_key").on(t.workspaceId, t.botId, t.projectId),
    foreignKey({
      name: "conversation_bot_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
    index("conversation_workspace_updated_idx").on(t.workspaceId, t.updatedAt, t.id),
  ],
);

export const message = pgTable(
  "message",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    parentId: uuid("parent_id"),
    role: text("role", { enum: ["owner", "bot", "tool"] }).notNull(),
    text: text("text").notNull(),
    clientMessageId: uuid("client_message_id"),
    runId: uuid("run_id"),
    source: text("source"),
    untrusted: boolean("untrusted").notNull().default(false),
    // 0024 (#301): autor de uma mensagem de bot num canal.
    authorBotId: uuid("author_bot_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("message_workspace_conversation_id_key").on(t.workspaceId, t.conversationId, t.id),
    foreignKey({
      name: "message_conversation_fkey",
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversation.workspaceId, conversation.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "message_parent_fkey",
      columns: [t.workspaceId, t.conversationId, t.parentId],
      foreignColumns: [t.workspaceId, t.conversationId, t.id],
    }).onDelete("cascade"),
    uniqueIndex("message_client_dedup_idx")
      .on(t.workspaceId, t.conversationId, t.clientMessageId)
      .where(sql`client_message_id IS NOT NULL`),
    index("message_conversation_order_idx").on(t.workspaceId, t.conversationId, t.createdAt, t.id),
    index("message_parent_idx")
      .on(t.workspaceId, t.conversationId, t.parentId, t.createdAt, t.id)
      .where(sql`parent_id IS NOT NULL`),
  ],
);

export const idempotencyKey = pgTable(
  "idempotency_key",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    actorKey: text("actor_key").notNull(),
    operation: text("operation").notNull(),
    key: uuid("key").notNull(),
    bodyHash: bytea("body_hash").notNull(),
    status: smallint("status").notNull(),
    response: jsonb("response").$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "idempotency_key_pkey", columns: [t.workspaceId, t.actorKey, t.operation, t.key] }),
    index("idempotency_key_created_idx").on(t.createdAt),
  ],
);

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });
export const botMemory = pgTable(
  "bot_memory",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id"),
    content: text("content").notNull(),
    external: boolean("external").notNull(),
    document: tsvector("document").generatedAlwaysAs(sql`to_tsvector('simple', content)`).notNull(),
    embedding: vector("embedding", { dimensions: 1024 }),
    pending: boolean("pending").generatedAlwaysAs(sql`embedding IS NULL`).notNull(),
  },
  (t) => [
    foreignKey({
      name: "memory_bot_fkey",
      columns: [t.workspaceId, t.botId],
      foreignColumns: [bot.workspaceId, bot.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "memory_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
    index("memory_scope_idx").on(t.workspaceId, t.botId, t.projectId),
    index("memory_document_idx").using("gin", t.document),
  ],
);

// 0005 (#172): feedback do dono (correção/recusa) e propostas versionadas de alteração de instruções.
export const botFeedback = pgTable(
  "bot_feedback",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    messageId: uuid("message_id").notNull(),
    runId: uuid("run_id"),
    kind: text("kind", { enum: ["correction", "refusal"] }).notNull(),
    text: text("text"),
    external: boolean("external").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    unique("bot_feedback_workspace_id_id_key").on(t.workspaceId, t.id),
    foreignKey({
      name: "bot_feedback_bot_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_feedback_conversation_fkey",
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversation.workspaceId, conversation.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_feedback_message_fkey",
      columns: [t.workspaceId, t.conversationId, t.messageId],
      foreignColumns: [message.workspaceId, message.conversationId, message.id],
    }).onDelete("cascade"),
    index("bot_feedback_scope_idx").on(t.workspaceId, t.botId, t.projectId, t.createdAt),
    index("bot_feedback_message_idx").on(t.workspaceId, t.messageId),
  ],
);

export const instructionProposal = pgTable(
  "instruction_proposal",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    messageId: uuid("message_id").notNull(),
    runId: uuid("run_id"),
    feedbackId: uuid("feedback_id").notNull(),
    kind: text("kind", { enum: ["correction", "refusal"] }).notNull(),
    beforeInstructions: text("before_instructions").notNull(),
    afterInstructions: text("after_instructions").notNull(),
    baseVersion: integer("base_version").notNull(),
    state: text("state", { enum: ["pending", "accepted", "rejected", "obsolete"] })
      .notNull()
      .default("pending"),
    createdAt: createdAt(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [
    unique("instruction_proposal_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("instruction_proposal_feedback_key").on(t.workspaceId, t.feedbackId),
    foreignKey({
      name: "instruction_proposal_bot_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
    foreignKey({
      name: "instruction_proposal_conversation_fkey",
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversation.workspaceId, conversation.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "instruction_proposal_message_fkey",
      columns: [t.workspaceId, t.conversationId, t.messageId],
      foreignColumns: [message.workspaceId, message.conversationId, message.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "instruction_proposal_feedback_fkey",
      columns: [t.workspaceId, t.feedbackId],
      foreignColumns: [botFeedback.workspaceId, botFeedback.id],
    }).onDelete("cascade"),
    index("instruction_proposal_list_idx").on(t.workspaceId, t.createdAt, t.id),
    index("instruction_proposal_bot_state_idx").on(t.workspaceId, t.botId, t.state),
    index("instruction_proposal_conversation_idx").on(t.workspaceId, t.conversationId, t.createdAt, t.id),
  ],
);

// 0006 (#173): trilha de auditoria encadeada por workspace (append-only, sem argumentos nem conteúdo).
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    seq: bigint("seq", { mode: "number" }).notNull(),
    actorType: text("actor_type", { enum: ["owner", "device", "bot", "system"] }).notNull(),
    actorId: text("actor_id").notNull(),
    botId: uuid("bot_id"),
    action: text("action").notNull(),
    target: text("target").notNull(),
    purpose: text("purpose").notNull(),
    result: text("result", { enum: ["allowed", "denied", "succeeded", "failed", "blocked"] }).notNull(),
    previousHash: text("previous_hash").notNull(),
    hash: text("hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("audit_log_workspace_seq_key").on(t.workspaceId, t.seq),
    index("audit_log_workspace_created_idx").on(t.workspaceId, t.createdAt, t.seq),
    index("audit_log_workspace_bot_idx").on(t.workspaceId, t.botId, t.seq).where(sql`bot_id IS NOT NULL`),
    index("audit_log_workspace_actor_idx").on(t.workspaceId, t.actorId, t.seq),
    index("audit_log_workspace_action_idx").on(t.workspaceId, t.action, t.seq),
    index("audit_log_workspace_result_idx").on(t.workspaceId, t.result, t.seq),
  ],
);

// 0007 (#175): aprovações persistidas com decisão única, consumo único e reconciliação.
export const toolApproval = pgTable(
  "tool_approval",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    runId: uuid("run_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    callId: text("call_id").notNull(),
    tool: text("tool").notNull(),
    toolClass: text("tool_class", {
      enum: ["read", "scoped_write", "spend", "external_send", "sensitive", "merge", "deploy", "internet"],
    }).notNull(),
    action: text("action").notNull(),
    target: text("target").notNull(),
    risk: text("risk", { enum: ["low", "medium", "high"] }).notNull(),
    cost: text("cost"),
    approvalReason: text("approval_reason", {
      enum: ["spend_requires_decision", "external_send_outside_scope", "sensitive_action"],
    }).notNull(),
    originKind: text("origin_kind", { enum: ["owner", "routine", "web", "email", "whatsapp"] }).notNull(),
    originUntrusted: boolean("origin_untrusted").notNull().default(false),
    argsHash: text("args_hash").notNull(),
    state: text("state", { enum: ["pending", "approved", "denied", "expired", "cancelled"] })
      .notNull()
      .default("pending"),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedByMemberId: uuid("decided_by_member_id"),
    decidedByDeviceId: uuid("decided_by_device_id"),
    decisionReason: text("decision_reason"),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    executionState: text("execution_state", {
      enum: ["none", "running", "succeeded", "failed", "uncertain", "reconciled"],
    })
      .notNull()
      .default("none"),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
    reconciledByMemberId: uuid("reconciled_by_member_id"),
    reconciledByDeviceId: uuid("reconciled_by_device_id"),
    reconciledOutcome: text("reconciled_outcome", { enum: ["succeeded", "failed", "cancelled"] }),
  },
  (t) => [
    unique("tool_approval_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("tool_approval_run_call_key").on(t.workspaceId, t.runId, t.callId),
    foreignKey({
      name: "tool_approval_bot_fkey",
      columns: [t.workspaceId, t.botId],
      foreignColumns: [bot.workspaceId, bot.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "tool_approval_project_fkey",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "tool_approval_decided_member_fkey",
      columns: [t.workspaceId, t.decidedByMemberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "tool_approval_decided_device_fkey",
      columns: [t.workspaceId, t.decidedByDeviceId],
      foreignColumns: [device.workspaceId, device.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "tool_approval_reconciled_member_fkey",
      columns: [t.workspaceId, t.reconciledByMemberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "tool_approval_reconciled_device_fkey",
      columns: [t.workspaceId, t.reconciledByDeviceId],
      foreignColumns: [device.workspaceId, device.id],
    }).onDelete("restrict"),
    index("tool_approval_workspace_list_idx").on(t.workspaceId, t.createdAt, t.id),
    index("tool_approval_workspace_state_idx").on(t.workspaceId, t.state, t.createdAt, t.id),
    index("tool_approval_pending_expires_idx").on(t.workspaceId, t.expiresAt).where(sql`state = 'pending'`),
    index("tool_approval_run_idx").on(t.workspaceId, t.runId, t.createdAt),
    index("tool_approval_uncertain_scope_idx")
      .on(t.workspaceId, t.botId, t.projectId, t.tool, t.argsHash)
      .where(sql`execution_state = 'uncertain'`),
  ],
);

export const vaultSecret = pgTable(
  "vault_secret",
  {
    id: uuid("id").primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id),
    name: text("name").notNull(),
    type: text("type", { enum: ["github_token", "api_key", "oauth", "env_bundle", "custom"] }).notNull(),
    ciphertext: text("ciphertext").notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    purpose: text("purpose", { enum: ["github_master", "cloudflare_master", "environment", "oauth", "connector"] }),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("vault_secret_workspace_created_idx").on(t.workspaceId, t.createdAt, t.id)],
);

export const vaultGrant = pgTable("vault_grant", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  secretId: uuid("secret_id").notNull(),
  purpose: text("purpose").notNull(),
  botId: uuid("bot_id"),
  projectId: uuid("project_id"),
  allBots: boolean("all_bots").notNull().default(false),
  ade: boolean("ade").notNull().default(false),
});

export const vaultAdeUse = pgTable(
  "vault_ade_use",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id),
    deviceId: uuid("device_id").notNull(),
    id: uuid("id").notNull(),
    secretId: uuid("secret_id").notNull(),
    purpose: text("purpose").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }).notNull(),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "vault_ade_use_pkey", columns: [t.deviceId, t.id] }),
    foreignKey({
      name: "vault_ade_use_device_fkey",
      columns: [t.workspaceId, t.deviceId],
      foreignColumns: [device.workspaceId, device.id],
    }).onDelete("cascade"),
    index("vault_ade_use_workspace_used_idx").on(t.workspaceId, t.usedAt),
  ],
);

// 0008 (#224): pedidos de chave criados pelo gateway para `secret.use` (sem guardar valores).
export const keyRequest = pgTable(
  "key_request",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    runId: uuid("run_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    callId: text("call_id").notNull(),
    purpose: text("purpose", { enum: ["github_master", "cloudflare_master", "environment", "oauth"] }).notNull(),
    secretName: text("secret_name"),
    requestedSecretId: uuid("requested_secret_id"),
    state: text("state", { enum: ["pending", "resolved", "denied", "expired", "cancelled"] })
      .notNull()
      .default("pending"),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedByMemberId: uuid("resolved_by_member_id"),
    resolvedByDeviceId: uuid("resolved_by_device_id"),
    resolvedSecretId: uuid("resolved_secret_id"),
    resolvedAccess: jsonb("resolved_access").$type<{
      botIds: string[];
      projectIds: string[];
      allBots: boolean;
      ade: boolean;
    }>(),
    resumedAt: timestamp("resumed_at", { withTimezone: true }),
  },
  (t) => [
    unique("key_request_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("key_request_run_call_key").on(t.workspaceId, t.runId, t.callId),
    foreignKey({
      name: "key_request_bot_fkey",
      columns: [t.workspaceId, t.botId],
      foreignColumns: [bot.workspaceId, bot.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "key_request_project_fkey",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "key_request_resolved_member_fkey",
      columns: [t.workspaceId, t.resolvedByMemberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "key_request_resolved_device_fkey",
      columns: [t.workspaceId, t.resolvedByDeviceId],
      foreignColumns: [device.workspaceId, device.id],
    }).onDelete("restrict"),
    index("key_request_workspace_list_idx").on(t.workspaceId, t.createdAt, t.id),
    index("key_request_workspace_state_idx").on(t.workspaceId, t.state, t.createdAt, t.id),
    index("key_request_pending_expires_idx").on(t.workspaceId, t.expiresAt).where(sql`state = 'pending'`),
    index("key_request_run_idx").on(t.workspaceId, t.runId, t.createdAt),
  ],
);

export const pushSubscription = pgTable(
  "push_subscription",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    state: text("state", { enum: ["active", "revoked", "gone"] })
      .notNull()
      .default("active"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("push_subscription_workspace_id_device_id_endpoint_key").on(t.workspaceId, t.deviceId, t.endpoint),
    foreignKey({
      name: "push_subscription_workspace_id_device_id_fkey",
      columns: [t.workspaceId, t.deviceId],
      foreignColumns: [device.workspaceId, device.id],
    }).onDelete("cascade"),
    index("push_subscription_workspace_active_idx").on(t.workspaceId, t.createdAt, t.id).where(sql`state = 'active'`),
    index("push_subscription_device_idx").on(t.deviceId),
  ],
);

export const pushDelivery = pgTable(
  "push_delivery",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id),
    subscriptionId: uuid("subscription_id")
      .notNull()
      .references(() => pushSubscription.id, { onDelete: "cascade" }),
    eventId: uuid("event_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "push_delivery_pkey", columns: [t.subscriptionId, t.eventId] }),
    index("push_delivery_workspace_created_idx").on(t.workspaceId, t.createdAt),
  ],
);

// 0010 (#188): uso de modelos por execução, deduplicado por run e quadro, com custo opcional por moeda.
export const usageEvent = pgTable(
  "usage_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    runId: uuid("run_id").notNull(),
    frameId: uuid("frame_id").notNull(),
    model: text("model").notNull(),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
    costAmount: numeric("cost_amount", { precision: 18, scale: 6 }),
    costCurrency: text("cost_currency"),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("usage_event_run_frame_key").on(t.workspaceId, t.runId, t.frameId),
    foreignKey({
      name: "usage_event_bot_fkey",
      columns: [t.workspaceId, t.botId],
      foreignColumns: [bot.workspaceId, bot.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "usage_event_project_fkey",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete("cascade"),
    index("usage_event_workspace_recorded_idx").on(t.workspaceId, t.recordedAt, t.id),
    index("usage_event_workspace_bot_recorded_idx").on(t.workspaceId, t.botId, t.recordedAt, t.id),
    index("usage_event_workspace_run_idx").on(t.workspaceId, t.runId),
  ],
);

// 0014 (#243): memória compartilhada de fatos do projeto.
export const projectMemory = pgTable(
  "project_memory",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    authorBotId: uuid("author_bot_id"),
    content: text("content").notNull(),
    external: boolean("external").notNull().default(false),
    document: tsvector("document").generatedAlwaysAs(sql`to_tsvector('simple', content)`).notNull(),
    embedding: vector("embedding", { dimensions: 1024 }),
    pending: boolean("pending").generatedAlwaysAs(sql`embedding IS NULL`).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "project_memory_project_fkey",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "project_memory_author_bot_fkey",
      columns: [t.workspaceId, t.authorBotId],
      foreignColumns: [bot.workspaceId, bot.id],
    }),
    index("project_memory_scope_idx").on(t.workspaceId, t.projectId),
    index("project_memory_document_idx").using("gin", t.document),
  ],
);

// 0025 (#304): skills dos bots, versões imutáveis e ligação global ao bot.
export const skill = pgTable(
  "skill",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    sourceKind: text("source_kind", { enum: ["editor", "zip", "github"] }).notNull(),
    sourceRef: text("source_ref"),
    currentVersionId: uuid("current_version_id"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("skill_workspace_id_id_key").on(t.workspaceId, t.id),
    uniqueIndex("skill_workspace_name_active_idx").on(t.workspaceId, t.name).where(sql`archived_at IS NULL`),
  ],
);

export const skillVersion = pgTable(
  "skill_version",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    skillId: uuid("skill_id").notNull(),
    number: integer("number").notNull(),
    state: text("state", { enum: ["staged", "published", "discarded"] })
      .notNull()
      .default("staged"),
    frontmatter: jsonb("frontmatter").$type<Record<string, unknown>>().notNull(),
    body: text("body").notNull(),
    sha256: bytea("sha256").notNull(),
    fileCount: integer("file_count").notNull(),
    totalBytes: integer("total_bytes").notNull(),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("skill_version_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("skill_version_workspace_skill_id_key").on(t.workspaceId, t.skillId, t.id),
    unique("skill_version_workspace_skill_number_key").on(t.workspaceId, t.skillId, t.number),
    foreignKey({
      name: "skill_version_skill_fkey",
      columns: [t.workspaceId, t.skillId],
      foreignColumns: [skill.workspaceId, skill.id],
    }).onDelete("cascade"),
  ],
);

export const skillFile = pgTable(
  "skill_file",
  {
    workspaceId: uuid("workspace_id").notNull(),
    versionId: uuid("version_id").notNull(),
    path: text("path").notNull(),
    mime: text("mime").notNull(),
    content: bytea("content").notNull(),
    sha256: bytea("sha256").notNull(),
  },
  (t) => [
    primaryKey({ name: "skill_file_pkey", columns: [t.workspaceId, t.versionId, t.path] }),
    foreignKey({
      name: "skill_file_version_fkey",
      columns: [t.workspaceId, t.versionId],
      foreignColumns: [skillVersion.workspaceId, skillVersion.id],
    }).onDelete("cascade"),
  ],
);

export const botSkill = pgTable(
  "bot_skill",
  {
    workspaceId: uuid("workspace_id").notNull(),
    botId: uuid("bot_id").notNull(),
    skillId: uuid("skill_id").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    pinnedVersionId: uuid("pinned_version_id"),
    version: integer("version").notNull().default(1),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "bot_skill_pkey", columns: [t.workspaceId, t.botId, t.skillId] }),
    foreignKey({
      name: "bot_skill_bot_fkey",
      columns: [t.workspaceId, t.botId],
      foreignColumns: [bot.workspaceId, bot.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_skill_skill_fkey",
      columns: [t.workspaceId, t.skillId],
      foreignColumns: [skill.workspaceId, skill.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_skill_pinned_version_fkey",
      columns: [t.workspaceId, t.skillId, t.pinnedVersionId],
      foreignColumns: [skillVersion.workspaceId, skillVersion.skillId, skillVersion.id],
    }),
    index("bot_skill_skill_idx").on(t.workspaceId, t.skillId),
  ],
);

// 0021 (#289, spec M4-03): WhatsApp. Conta do dono, conversas, mensagens, ligações do dono, níveis por bot e projeto,
// padrões para conversas novas, fila de envio e códigos de aprovação por texto.
export const whatsappAccount = pgTable(
  "whatsapp_account",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id),
    gateway: text("gateway", { enum: ["whatsmiau"] })
      .notNull()
      .default("whatsmiau"),
    instanceId: text("instance_id"),
    apiSecretId: uuid("api_secret_id").notNull(),
    instanceSecretId: uuid("instance_secret_id"),
    webhookSecretId: uuid("webhook_secret_id").notNull(),
    webhookTokenHash: bytea("webhook_token_hash").notNull(),
    ownerJid: text("owner_jid"),
    state: text("state", { enum: ["pending_qr", "connecting", "connected", "logged_out", "error"] })
      .notNull()
      .default("pending_qr"),
    historyImportedAt: timestamp("history_imported_at", { withTimezone: true }),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [
    unique("whatsapp_account_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("whatsapp_account_webhook_token_hash_key").on(t.webhookTokenHash),
    uniqueIndex("whatsapp_account_one_active_idx").on(t.workspaceId).where(sql`removed_at IS NULL`),
  ],
);

export const whatsappChat = pgTable(
  "whatsapp_chat",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    jid: text("jid").notNull(),
    kind: text("kind", { enum: ["self", "direct", "group"] }).notNull(),
    name: text("name").notNull().default(""),
    ownerOnly: boolean("owner_only").notNull().default(false),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("whatsapp_chat_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("whatsapp_chat_jid_key").on(t.workspaceId, t.accountId, t.jid),
    foreignKey({
      name: "whatsapp_chat_account_fkey",
      columns: [t.workspaceId, t.accountId],
      foreignColumns: [whatsappAccount.workspaceId, whatsappAccount.id],
    }).onDelete("cascade"),
    index("whatsapp_chat_recent_idx").on(t.workspaceId, t.lastMessageAt.desc().nullsLast(), t.id.desc()),
  ],
);

export const whatsappMessage = pgTable(
  "whatsapp_message",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    chatId: uuid("chat_id").notNull(),
    remoteId: text("remote_id").notNull(),
    fromMe: boolean("from_me").notNull(),
    senderJid: text("sender_jid"),
    senderName: text("sender_name"),
    kind: text("kind", { enum: ["text", "image", "audio", "video", "document", "sticker", "other"] }).notNull(),
    text: text("text").notNull().default(""),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("whatsapp_message_remote_key").on(t.workspaceId, t.chatId, t.remoteId),
    foreignKey({
      name: "whatsapp_message_chat_fkey",
      columns: [t.workspaceId, t.chatId],
      foreignColumns: [whatsappChat.workspaceId, whatsappChat.id],
    }).onDelete("cascade"),
    index("whatsapp_message_chat_sent_idx").on(t.workspaceId, t.chatId, t.sentAt.desc(), t.id.desc()),
  ],
);

export const whatsappLink = pgTable(
  "whatsapp_link",
  {
    workspaceId: uuid("workspace_id").notNull(),
    chatId: uuid("chat_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "whatsapp_link_pkey", columns: [t.workspaceId, t.chatId, t.botId] }),
    foreignKey({
      name: "whatsapp_link_chat_fkey",
      columns: [t.workspaceId, t.chatId],
      foreignColumns: [whatsappChat.workspaceId, whatsappChat.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "whatsapp_link_bot_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
  ],
);

export const whatsappScope = pgTable(
  "whatsapp_scope",
  {
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    botId: uuid("bot_id").notNull(),
    chatId: uuid("chat_id").notNull(),
    level: text("level", { enum: ["blocked", "draft", "auto"] }).notNull(),
    version: integer("version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "whatsapp_scope_pkey", columns: [t.workspaceId, t.projectId, t.botId, t.chatId] }),
    foreignKey({
      name: "whatsapp_scope_bot_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
    foreignKey({
      name: "whatsapp_scope_chat_fkey",
      columns: [t.workspaceId, t.chatId],
      foreignColumns: [whatsappChat.workspaceId, whatsappChat.id],
    }).onDelete("cascade"),
    uniqueIndex("whatsapp_scope_one_auto_idx").on(t.workspaceId, t.chatId).where(sql`level = 'auto'`),
    index("whatsapp_scope_bot_idx").on(t.workspaceId, t.projectId, t.botId),
  ],
);

export const whatsappDefault = pgTable(
  "whatsapp_default",
  {
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    botId: uuid("bot_id").notNull(),
    accountId: uuid("account_id").notNull(),
    level: text("level", { enum: ["blocked", "draft"] })
      .notNull()
      .default("blocked"),
    version: integer("version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "whatsapp_default_pkey", columns: [t.workspaceId, t.projectId, t.botId, t.accountId] }),
    foreignKey({
      name: "whatsapp_default_bot_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
    foreignKey({
      name: "whatsapp_default_account_fkey",
      columns: [t.workspaceId, t.accountId],
      foreignColumns: [whatsappAccount.workspaceId, whatsappAccount.id],
    }).onDelete("cascade"),
    index("whatsapp_default_account_idx").on(t.workspaceId, t.accountId).where(sql`level = 'draft'`),
  ],
);

export const whatsappOutbox = pgTable(
  "whatsapp_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    chatId: uuid("chat_id").notNull(),
    botId: uuid("bot_id").notNull(),
    runId: uuid("run_id"),
    callId: text("call_id"),
    draftId: uuid("draft_id"),
    text: text("text").notNull(),
    state: text("state", { enum: ["queued", "sending", "sent", "failed", "cancelled"] })
      .notNull()
      .default("queued"),
    notBefore: timestamp("not_before", { withTimezone: true }).notNull(),
    remoteId: text("remote_id"),
    attempts: smallint("attempts").notNull().default(0),
    errorCode: text("error_code"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "whatsapp_outbox_chat_fkey",
      columns: [t.workspaceId, t.chatId],
      foreignColumns: [whatsappChat.workspaceId, whatsappChat.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "whatsapp_outbox_bot_fkey",
      columns: [t.workspaceId, t.botId],
      foreignColumns: [bot.workspaceId, bot.id],
    }).onDelete("cascade"),
    uniqueIndex("whatsapp_outbox_call_idx").on(t.workspaceId, t.runId, t.callId).where(sql`run_id IS NOT NULL`),
    uniqueIndex("whatsapp_outbox_draft_idx").on(t.workspaceId, t.draftId).where(sql`draft_id IS NOT NULL`),
    index("whatsapp_outbox_due_idx").on(t.notBefore, t.id).where(sql`state = 'queued'`),
  ],
);

export const whatsappPrompt = pgTable(
  "whatsapp_prompt",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    approvalId: uuid("approval_id").notNull(),
    codeHash: bytea("code_hash").notNull(),
    failedAttempts: smallint("failed_attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "whatsapp_prompt_approval_fkey",
      columns: [t.workspaceId, t.approvalId],
      foreignColumns: [toolApproval.workspaceId, toolApproval.id],
    }).onDelete("cascade"),
    index("whatsapp_prompt_open_idx").on(t.workspaceId, t.expiresAt).where(sql`used_at IS NULL`),
  ],
);

// 0019 (#283): conectores MCP por URL com OAuth. Tokens e `client_secret` ficam no Vault (finalidade `connector`).
export const mcpOauthClient = pgTable(
  "mcp_oauth_client",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id),
    issuer: text("issuer").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    clientId: text("client_id").notNull(),
    clientSecretId: uuid("client_secret_id"),
    registration: text("registration", { enum: ["cimd", "dcr", "manual"] }).notNull(),
    tokenAuthMethod: text("token_auth_method", { enum: ["none", "client_secret_post", "client_secret_basic"] })
      .notNull()
      .default("none"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("mcp_oauth_client_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("mcp_oauth_client_issuer_redirect_key").on(t.workspaceId, t.issuer, t.redirectUri),
  ],
);

export const mcpConnector = pgTable(
  "mcp_connector",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    url: text("url").notNull(),
    transport: text("transport", { enum: ["streamable_http", "sse"] })
      .notNull()
      .default("streamable_http"),
    authKind: text("auth_kind", { enum: ["none", "oauth", "api_key"] }).notNull(),
    secretId: uuid("secret_id"),
    state: text("state", { enum: ["pending_auth", "ok", "expired", "error", "disabled"] })
      .notNull()
      .default("pending_auth"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    toolsSyncedAt: timestamp("tools_synced_at", { withTimezone: true }),
    errorCode: text("error_code"),
    oauthIssuer: text("oauth_issuer"),
    oauthScope: text("oauth_scope"),
    oauthClientId: uuid("oauth_client_id"),
    tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [
    unique("mcp_connector_workspace_id_id_key").on(t.workspaceId, t.id),
    foreignKey({
      name: "mcp_connector_project_fkey",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "mcp_connector_oauth_client_fkey",
      columns: [t.workspaceId, t.oauthClientId],
      foreignColumns: [mcpOauthClient.workspaceId, mcpOauthClient.id],
    }),
    uniqueIndex("mcp_connector_slug_active_idx").on(t.workspaceId, t.projectId, t.slug).where(sql`removed_at IS NULL`),
    index("mcp_connector_project_list_idx").on(t.workspaceId, t.projectId, t.createdAt, t.id),
  ],
);

export const mcpOauthFlow = pgTable(
  "mcp_oauth_flow",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectorId: uuid("connector_id").notNull(),
    oauthClientId: uuid("oauth_client_id").notNull(),
    stateHash: bytea("state_hash").notNull(),
    verifierCiphertext: text("verifier_ciphertext").notNull(),
    deviceId: uuid("device_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("mcp_oauth_flow_state_hash_key").on(t.stateHash),
    foreignKey({
      name: "mcp_oauth_flow_connector_fkey",
      columns: [t.workspaceId, t.connectorId],
      foreignColumns: [mcpConnector.workspaceId, mcpConnector.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "mcp_oauth_flow_client_fkey",
      columns: [t.workspaceId, t.oauthClientId],
      foreignColumns: [mcpOauthClient.workspaceId, mcpOauthClient.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "mcp_oauth_flow_device_fkey",
      columns: [t.workspaceId, t.deviceId],
      foreignColumns: [device.workspaceId, device.id],
    }).onDelete("cascade"),
    index("mcp_oauth_flow_connector_idx").on(t.workspaceId, t.connectorId).where(sql`used_at IS NULL`),
  ],
);

export const mcpTool = pgTable(
  "mcp_tool",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectorId: uuid("connector_id").notNull(),
    remoteName: text("remote_name").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    inputSchema: jsonb("input_schema").$type<Record<string, unknown>>().notNull(),
    schemaHash: bytea("schema_hash").notNull(),
    hints: jsonb("hints").$type<Record<string, unknown>>().notNull().default({}),
    decision: text("decision", { enum: ["ask", "allow", "deny"] })
      .notNull()
      .default("ask"),
    approvedHash: bytea("approved_hash"),
    version: integer("version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [
    unique("mcp_tool_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("mcp_tool_remote_name_key").on(t.workspaceId, t.connectorId, t.remoteName),
    foreignKey({
      name: "mcp_tool_connector_fkey",
      columns: [t.workspaceId, t.connectorId],
      foreignColumns: [mcpConnector.workspaceId, mcpConnector.id],
    }).onDelete("cascade"),
  ],
);

// 0020 (#286): contas de e-mail IMAP/SMTP, acesso dos bots, destinatários, gatilho e fila de envio.
// `mail_watch` e `mail_seen` também têm FK para `routine`, que fica fora deste espelho.
export const mailAccount = pgTable(
  "mail_account",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    label: text("label").notNull(),
    address: text("address").notNull(),
    imapHost: text("imap_host").notNull(),
    imapPort: integer("imap_port").notNull().default(993),
    smtpHost: text("smtp_host").notNull(),
    smtpPort: integer("smtp_port").notNull(),
    username: text("username").notNull(),
    secretId: uuid("secret_id").notNull(),
    state: text("state", { enum: ["unchecked", "ok", "invalid", "unavailable", "disabled"] })
      .notNull()
      .default("unchecked"),
    errorCode: text("error_code", { enum: ["auth_failed", "tls_failed", "unreachable", "timeout", "blocked"] }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [
    unique("mail_account_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("mail_account_workspace_id_id_project_key").on(t.workspaceId, t.id, t.projectId),
    foreignKey({
      name: "mail_account_project_fkey",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete("cascade"),
    uniqueIndex("mail_account_address_active_idx")
      .on(t.workspaceId, t.projectId, t.address)
      .where(sql`removed_at IS NULL`),
    index("mail_account_project_list_idx").on(t.workspaceId, t.projectId, t.createdAt, t.id),
  ],
);

export const mailBotAccess = pgTable(
  "mail_bot_access",
  {
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    canRead: boolean("can_read").notNull().default(false),
    canSend: boolean("can_send").notNull().default(false),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "mail_bot_access_pkey", columns: [t.workspaceId, t.accountId, t.botId] }),
    foreignKey({
      name: "mail_bot_access_account_fkey",
      columns: [t.workspaceId, t.accountId, t.projectId],
      foreignColumns: [mailAccount.workspaceId, mailAccount.id, mailAccount.projectId],
    }).onDelete("cascade"),
    foreignKey({
      name: "mail_bot_access_bot_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
    index("mail_bot_access_bot_idx").on(t.workspaceId, t.botId, t.projectId),
  ],
);

export const mailRecipientScope = pgTable(
  "mail_recipient_scope",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    botId: uuid("bot_id").notNull(),
    pattern: text("pattern").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("mail_recipient_scope_pattern_key").on(t.workspaceId, t.accountId, t.botId, t.pattern),
    foreignKey({
      name: "mail_recipient_scope_access_fkey",
      columns: [t.workspaceId, t.accountId, t.botId],
      foreignColumns: [mailBotAccess.workspaceId, mailBotAccess.accountId, mailBotAccess.botId],
    }).onDelete("cascade"),
  ],
);

export const mailWatch = pgTable(
  "mail_watch",
  {
    routineId: uuid("routine_id").primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    folder: text("folder").notNull().default("INBOX"),
    uidValidity: bigint("uid_validity", { mode: "number" }),
    lastUid: bigint("last_uid", { mode: "number" }),
    lastPolledAt: timestamp("last_polled_at", { withTimezone: true }),
    errorCode: text("error_code"),
  },
  (t) => [
    foreignKey({
      name: "mail_watch_account_fkey",
      columns: [t.workspaceId, t.accountId],
      foreignColumns: [mailAccount.workspaceId, mailAccount.id],
    }).onDelete("cascade"),
  ],
);

export const mailSeen = pgTable(
  "mail_seen",
  {
    workspaceId: uuid("workspace_id").notNull(),
    routineId: uuid("routine_id").notNull(),
    messageKey: bytea("message_key").notNull(),
    seenAt: timestamp("seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "mail_seen_pkey", columns: [t.workspaceId, t.routineId, t.messageKey] })],
);

export const mailOutbox = pgTable(
  "mail_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    botId: uuid("bot_id").notNull(),
    runId: uuid("run_id"),
    callId: text("call_id"),
    draftId: uuid("draft_id"),
    recipients: text("recipients").array().notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    inReplyTo: text("in_reply_to"),
    state: text("state", { enum: ["queued", "sending", "sent", "failed"] })
      .notNull()
      .default("queued"),
    attempts: smallint("attempts").notNull().default(0),
    errorCode: text("error_code"),
    createdAt: createdAt(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "mail_outbox_account_fkey",
      columns: [t.workspaceId, t.accountId],
      foreignColumns: [mailAccount.workspaceId, mailAccount.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "mail_outbox_bot_fkey",
      columns: [t.workspaceId, t.botId],
      foreignColumns: [bot.workspaceId, bot.id],
    }).onDelete("cascade"),
    uniqueIndex("mail_outbox_call_idx").on(t.workspaceId, t.runId, t.callId).where(sql`run_id IS NOT NULL`),
    uniqueIndex("mail_outbox_draft_idx").on(t.workspaceId, t.draftId).where(sql`draft_id IS NOT NULL`),
    index("mail_outbox_pending_idx").on(t.createdAt, t.id).where(sql`state IN ('queued', 'sending')`),
  ],
);

// 0024 (#301): canais com vários bots, membros e decisões de roteamento.
export const channel = pgTable(
  "channel",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    name: text("name").notNull(),
    topic: text("topic").notNull().default(""),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    botStreak: smallint("bot_streak").notNull().default(0),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("channel_workspace_id_id_key").on(t.workspaceId, t.id),
    unique("channel_workspace_id_project_key").on(t.workspaceId, t.id, t.projectId),
    unique("channel_conversation_key").on(t.workspaceId, t.conversationId),
    index("channel_project_order_idx").on(t.workspaceId, t.projectId, t.createdAt, t.id),
  ],
);

export const channelMember = pgTable(
  "channel_member",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    readsAll: boolean("reads_all").notNull().default(false),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: "channel_member_pkey", columns: [t.workspaceId, t.channelId, t.botId] }),
    foreignKey({
      name: "channel_member_channel_fkey",
      columns: [t.workspaceId, t.channelId, t.projectId],
      foreignColumns: [channel.workspaceId, channel.id, channel.projectId],
    }).onDelete("cascade"),
    foreignKey({
      name: "channel_member_bot_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
  ],
);

export const routerDecision = pgTable(
  "router_decision",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    messageId: uuid("message_id").notNull(),
    strategy: text("strategy", { enum: ["mention", "jev", "haiku", "rules"] }).notNull(),
    botIds: uuid("bot_ids").array().notNull(),
    latencyMs: integer("latency_ms"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    errorCode: text("error_code"),
    createdAt: createdAt(),
  },
  (t) => [unique("router_decision_message_key").on(t.workspaceId, t.messageId)],
);

// 0022 (#295): browser do bot. A entrada do dono nunca vai ao banco: nenhuma coluna a recebe.
export type BrowserSessionState = "queued" | "starting" | "active" | "idle" | "taken" | "closed" | "failed";
export type BrowserCloseReason = "idle" | "owner" | "run_end" | "error" | "capacity" | "profile_cleared";

export const browserSession = pgTable(
  "browser_session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    botId: uuid("bot_id").notNull(),
    projectId: uuid("project_id").notNull(),
    runId: uuid("run_id"),
    state: text("state", {
      enum: ["queued", "starting", "active", "idle", "taken", "closed", "failed"],
    }).notNull(),
    holder: text("holder", { enum: ["bot", "owner"] })
      .notNull()
      .default("bot"),
    takenByDeviceId: uuid("taken_by_device_id"),
    currentHost: text("current_host"),
    queuedAt: timestamp("queued_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closeReason: text("close_reason", {
      enum: ["idle", "owner", "run_end", "error", "capacity", "profile_cleared"],
    }),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    unique("browser_session_workspace_id_id_key").on(t.workspaceId, t.id),
    foreignKey({
      name: "browser_session_bot_project_fkey",
      columns: [t.workspaceId, t.botId, t.projectId],
      foreignColumns: [botProject.workspaceId, botProject.botId, botProject.projectId],
    }).onDelete("cascade"),
    uniqueIndex("browser_session_bot_open_idx")
      .on(t.workspaceId, t.botId)
      .where(sql`state NOT IN ('closed', 'failed')`),
    index("browser_session_queue_idx").on(t.workspaceId, t.queuedAt).where(sql`state = 'queued'`),
  ],
);

export const browserHandoff = pgTable(
  "browser_handoff",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    kind: text("kind", { enum: ["take", "return"] }).notNull(),
    deviceId: uuid("device_id").notNull(),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "browser_handoff_session_fkey",
      columns: [t.workspaceId, t.sessionId],
      foreignColumns: [browserSession.workspaceId, browserSession.id],
    }).onDelete("cascade"),
    index("browser_handoff_session_idx").on(t.workspaceId, t.sessionId, t.createdAt),
  ],
);

export const tables = {
  browserSession,
  browserHandoff,
  channel,
  channelMember,
  routerDecision,
  pushSubscription,
  pushDelivery,
  usageEvent,
  keyRequest,
  vaultAdeUse,
  vaultGrant,
  vaultSecret,
  auditLog,
  toolApproval,
  botFeedback,
  botMemory,
  botTurn,
  instructionProposal,
  workspace,
  member,
  project,
  projectMemory,
  bot,
  botProject,
  botToolGrantSet,
  botToolGrant,
  device,
  memberCredential,
  webSession,
  pairingChallenge,
  eventTicket,
  workspaceEventSeq,
  workspaceEvent,
  botSession,
  conversation,
  message,
  whatsappAccount,
  whatsappChat,
  whatsappMessage,
  whatsappLink,
  whatsappScope,
  whatsappDefault,
  whatsappOutbox,
  whatsappPrompt,
  idempotencyKey,
  skill,
  skillVersion,
  skillFile,
  botSkill,
  mcpOauthClient,
  mcpConnector,
  mcpOauthFlow,
  mcpTool,
  mailAccount,
  mailBotAccess,
  mailRecipientScope,
  mailWatch,
  mailSeen,
  mailOutbox,
};
