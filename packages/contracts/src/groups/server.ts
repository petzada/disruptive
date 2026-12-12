/** `server` group: information about the running ADE server. */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

export const ServerInfo = Schema.Struct({
  /** Version of the server (its package.json). */
  version: Schema.String,
  /** Resolved data directory (database, logs, attachments). */
  dataDir: Schema.String,
  /** `process.platform` of the server: `win32`, `darwin`, `linux`... */
  platform: Schema.String,
});
export type ServerInfo = typeof ServerInfo.Type;

export const ServerInfoRpc = Rpc.make("server.info", {
  payload: Schema.Struct({}),
  success: ServerInfo,
});

export const ServerRpcs = RpcGroup.make(ServerInfoRpc);
