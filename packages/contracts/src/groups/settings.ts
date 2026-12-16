/**
 * `settings` group: the Ajustes the ade-server applies (spec m1/08 §Ajustes). Theme, language and
 * notifications live in the UI (they never reach the server); secrets never come here (keyring).
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { InvalidSetting } from "../errors.ts";
import { PermissionMode } from "./project.ts";

/** Reasoning effort levels the Claude Code accepts. */
export const EffortLevel = Schema.Literals(["low", "medium", "high", "xhigh", "max"]);
export type EffortLevel = typeof EffortLevel.Type;

/** Density of the UI (spec M3-08): `simple` hides technical controls; it never relaxes any rule. */
export const UiMode = Schema.Literals(["simple", "advanced"]);
export type UiMode = typeof UiMode.Type;

export const Settings = Schema.Struct({
  /** Shell of new terminals (absolute path or a command on the PATH). `null`: the default one. */
  terminalShell: Schema.NullOr(Schema.String),
  /** Folder of new worktrees (`<folder>/<repo>/<slug>`). `null`: `<dataDir>/worktrees`. */
  worktreesDir: Schema.NullOr(Schema.String),
  /** Folders `project.detect` scans. `null`: Desktop, Documents and the clone folder. */
  detectRoots: Schema.NullOr(Schema.Array(Schema.String)),
  /** Default parent folder of `project.clone`. `null`: `C:\dev` on Windows (`~/dev` elsewhere). */
  cloneDir: Schema.NullOr(Schema.String),
  /** Model of new threads: `default` (the Claude Code's own default) or a model id/alias. */
  defaultModel: Schema.String,
  /** Effort of new threads. `null`: the model's default. */
  defaultEffort: Schema.NullOr(EffortLevel),
  /** Permission mode default of projects added from now on. */
  defaultPermissionMode: PermissionMode,
  /** Claude Code compacts the conversation by itself when the context fills. */
  autoCompact: Schema.Boolean,
  /** Context use (in %) that triggers the automatic compaction: an integer from 50 to 95. */
  autoCompactPercent: Schema.Number,
  /**
   * Load the claude.ai connectors of the account in the agent sessions. Off by default: they cost
   * hundreds of thousands of tokens per turn (spike 0.5.3).
   */
  claudeAiConnectors: Schema.Boolean,
  /**
   * When the first run (spec m1/08 §Primeira abertura) was finished or skipped, ISO 8601 UTC.
   * `null`: never; the app shows it while there is no project.
   */
  onboardingCompletedAt: Schema.NullOr(Schema.String),
  /**
   * Simple or Advanced mode (spec M3-08). Additive and optional in the schema; the ade-server always
   * sends it, `"simple"` when it was never set.
   */
  uiMode: Schema.optionalKey(UiMode),
});
export type Settings = typeof Settings.Type;

/** What each `null` of `Settings` stands for on this PC, for the UI to show. */
export const SettingsDefaults = Schema.Struct({
  terminalShell: Schema.String,
  worktreesDir: Schema.String,
  detectRoots: Schema.Array(Schema.String),
  cloneDir: Schema.String,
});
export type SettingsDefaults = typeof SettingsDefaults.Type;

export const SettingsState = Schema.Struct({
  settings: Settings,
  defaults: SettingsDefaults,
});
export type SettingsState = typeof SettingsState.Type;

/** A partial `Settings`: only the keys present change. */
export const SettingsPatch = Schema.Struct({
  terminalShell: Schema.optionalKey(Settings.fields.terminalShell),
  worktreesDir: Schema.optionalKey(Settings.fields.worktreesDir),
  detectRoots: Schema.optionalKey(Settings.fields.detectRoots),
  cloneDir: Schema.optionalKey(Settings.fields.cloneDir),
  defaultModel: Schema.optionalKey(Settings.fields.defaultModel),
  defaultEffort: Schema.optionalKey(Settings.fields.defaultEffort),
  defaultPermissionMode: Schema.optionalKey(Settings.fields.defaultPermissionMode),
  autoCompact: Schema.optionalKey(Settings.fields.autoCompact),
  autoCompactPercent: Schema.optionalKey(Settings.fields.autoCompactPercent),
  claudeAiConnectors: Schema.optionalKey(Settings.fields.claudeAiConnectors),
  onboardingCompletedAt: Schema.optionalKey(Settings.fields.onboardingCompletedAt),
  uiMode: Schema.optionalKey(UiMode),
});
export type SettingsPatch = typeof SettingsPatch.Type;

export const SettingsGetRpc = Rpc.make("settings.get", {
  payload: Schema.Struct({}),
  success: SettingsState,
});

export const SettingsUpdateRpc = Rpc.make("settings.update", {
  payload: SettingsPatch,
  /** The whole state after the change (also sent to every client as `settings.updated`). */
  success: SettingsState,
  /** A value out of range (relative path, unknown shell, percent outside 50–95...): nothing is saved. */
  error: InvalidSetting,
});

export const SettingsRpcs = RpcGroup.make(SettingsGetRpc, SettingsUpdateRpc);
