import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Espelho tipado das migrações 0001. A migração em SQL é a fonte; um teste confere as colunas.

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
    createdAt: createdAt(),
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
    brain: jsonb("brain").$type<Brain>().notNull(),
    fallback: jsonb("fallback").$type<Brain>(),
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

export const tables = { workspace, member, project, bot, botProject, device, memberCredential, webSession };
