/**
 * `commands` group: what the composer's `/` lists (spec m1/04 §Composer, `/`).
 *
 * `commands.list` gives the disruptive's own commands (`builtin`: the UI runs them, nothing goes to the
 * agent) and the commands and skills Claude Code can run in the thread's folder: the project's and the
 * user's (`.claude/commands/*.md`, `.claude/skills/<name>/SKILL.md`), the plugins' and Claude Code's own.
 * Picking one of those puts `/name` at the start of the message, and Claude Code runs it.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { NotFound } from "../errors.ts";

/** The disruptive's own commands, run by the UI (spec m1/04 §Composer, `/`). */
export const BUILTIN_COMMANDS = ["clear", "compact", "model", "permissions", "review"] as const;
export type BuiltinCommand = (typeof BUILTIN_COMMANDS)[number];

/**
 * Where a command comes from:
 * - `builtin`: the disruptive's own (its description is translated by the UI);
 * - `project`: `.claude/` of the thread's folder (or of a parent, up to the repository root);
 * - `user`: `~/.claude/` (or `CLAUDE_CONFIG_DIR`);
 * - `plugin`: a plugin or an MCP server, as Claude Code reports it;
 * - `claude`: Claude Code's own (`/init`, `/review`...).
 */
export const CommandSource = Schema.Literals(["builtin", "project", "user", "plugin", "claude"]);
export type CommandSource = typeof CommandSource.Type;

export const SlashCommand = Schema.Struct({
  /** Without the `/`. */
  name: Schema.String,
  /** One line; may be empty. Text from the user's files: show it as text, never as HTML. */
  description: Schema.String,
  source: CommandSource,
  /** `skill`: a `SKILL.md`; `command`: everything else. */
  kind: Schema.Literals(["command", "skill"]),
  /** What goes after the name (`argument-hint`, e.g. `<arquivo>`). */
  argumentHint: Schema.optionalKey(Schema.String),
});
export type SlashCommand = typeof SlashCommand.Type;

/**
 * The commands of the thread's folder or, without `threadId`, of the project's folder ("Nova thread").
 * Built-ins first, then project, user, plugin and Claude Code; by name in each. `NotFound` when neither
 * the thread nor the project exists.
 */
export const CommandsListRpc = Rpc.make("commands.list", {
  payload: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    projectId: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Array(SlashCommand),
  error: NotFound,
});

export const CommandsRpcs = RpcGroup.make(CommandsListRpc);
