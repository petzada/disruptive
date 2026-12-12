/** `providers` group: whether the agents and tools the ADE needs are installed and signed in. */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

export const ClaudeStatus = Schema.Struct({
  /** A Claude Code CLI was found and is at least `minVersion`. */
  installed: Schema.Boolean,
  /** Signed in (`claude auth status`). False when not installed. */
  loggedIn: Schema.Boolean,
  /** Version of the CLI found, even when too old. */
  version: Schema.optionalKey(Schema.String),
  /** Path of the executable found. */
  path: Schema.optionalKey(Schema.String),
  /** Oldest CLI the bundled Agent SDK works with. */
  minVersion: Schema.String,
  /** Found, but older than `minVersion` ("Atualize o Claude Code"). */
  outdated: Schema.Boolean,
});
export type ClaudeStatus = typeof ClaudeStatus.Type;

export const ToolStatus = Schema.Struct({
  installed: Schema.Boolean,
  version: Schema.optionalKey(Schema.String),
});
export type ToolStatus = typeof ToolStatus.Type;

export const ProvidersStatus = Schema.Struct({
  claude: ClaudeStatus,
  git: ToolStatus,
});
export type ProvidersStatus = typeof ProvidersStatus.Type;

export const ProvidersStatusRpc = Rpc.make("providers.status", {
  payload: Schema.Struct({
    /** Checks again instead of using the cached answer (about a minute old at most). */
    refresh: Schema.optionalKey(Schema.Boolean),
  }),
  success: ProvidersStatus,
});

export const ProvidersRpcs = RpcGroup.make(ProvidersStatusRpc);
