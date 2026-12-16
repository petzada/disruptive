/**
 * The UI ↔ ade-server RPC contract (ADR 0001/0003, docs/contracts/ade-rpc.md): `effect/rpc` over the
 * local WebSocket `/ws?token=`, JSON serialization. One file per group in `groups/`, merged here.
 */

import * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import { ConnectionState, LocalProvider } from "./connections.ts";
import { ApprovalRpcs } from "./groups/approval.ts";
import { AttachmentRpcs } from "./groups/attachment.ts";
import { CommandsRpcs } from "./groups/commands.ts";
import { DiffRpcs } from "./groups/diff.ts";
import { EventsRpcs } from "./groups/events.ts";
import { FilesRpcs } from "./groups/files.ts";
import { GitRpcs } from "./groups/git.ts";
import { GitHubRpcs } from "./groups/github.ts";
import { HandoffRpcs } from "./groups/handoff.ts";
import { MessageRpcs } from "./groups/message.ts";
import { PrRpcs } from "./groups/pr.ts";
import { ProjectRpcs } from "./groups/project.ts";
import { ProvidersRpcs } from "./groups/providers.ts";
import { QueueRpcs } from "./groups/queue.ts";
import { SearchRpcs } from "./groups/search.ts";
import { ServerRpcs } from "./groups/server.ts";
import { SettingsRpcs } from "./groups/settings.ts";
import { TerminalRpcs } from "./groups/terminal.ts";
import { ThreadRpcs } from "./groups/thread.ts";
import { WorkspaceRpcs } from "./groups/workspace.ts";

/** WebSocket path of the RPC endpoint. The token goes in `?token=`. */
export const ADE_RPC_PATH = "/ws";

/** Every RPC the ade-server serves. New groups are merged here (`ServerRpcs.merge(ProjectRpcs, ...)`). */
export const AdeRpcGroup = ServerRpcs.merge(
  ProjectRpcs,
  RpcGroup.make(
    Rpc.make("connections.check", { payload: Schema.Struct({ provider: LocalProvider }), success: ConnectionState }),
  ),
  GitHubRpcs,
  ThreadRpcs,
  MessageRpcs,
  QueueRpcs,
  ApprovalRpcs,
  ProvidersRpcs,
  TerminalRpcs,
  EventsRpcs,
  GitRpcs,
  PrRpcs,
  DiffRpcs,
  SettingsRpcs,
  FilesRpcs,
  WorkspaceRpcs,
  AttachmentRpcs,
  CommandsRpcs,
  HandoffRpcs,
  SearchRpcs,
);
export type AdeRpcGroup = typeof AdeRpcGroup;

/** Typed client of the whole group: `client["server.info"]({})`. */
export type AdeRpcClient = RpcClient.FromGroup<AdeRpcGroup, RpcClientError.RpcClientError>;
