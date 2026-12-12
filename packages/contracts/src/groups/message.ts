/**
 * `message` group: talking to the agent of a thread (spec m1/03 §Adaptador, m1/04 §Fila).
 *
 * The answer streams as events (docs/contracts/ade-rpc.md §Eventos): `message.added`, `message.delta`,
 * `message.partUpdated`, `turn.started`, `turn.finished`, `turn.error`, `approval.*`, `thread.updated`,
 * `queue.updated`.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { Busy, GitError, NotFound, ProviderNotInstalled, ProviderNotLoggedIn } from "../errors.ts";
import { Part } from "./thread.ts";

/**
 * `auto`: starts a turn when the thread is idle, else goes to the thread queue (`queued: true`, see the
 * `queue` group). `now` ("Enviar agora"): starts a turn when the thread is idle, else is steered into
 * the running turn (`queued: false`); `Busy` when the provider does not take messages mid-turn.
 */
export const MessageDelivery = Schema.Literals(["auto", "now"]);
export type MessageDelivery = typeof MessageDelivery.Type;

export const MessageSendRpc = Rpc.make("message.send", {
  payload: Schema.Struct({
    threadId: Schema.String,
    /** `text`, `image` and `fileRef` parts. */
    parts: Schema.Array(Part),
    delivery: MessageDelivery,
  }),
  /**
   * `messageId` is the message (`queued: false`) or the queue item (`queued: true`). To an archived
   * thread, the message reopens it (`thread.unarchive`); while its setup runs the message is held and
   * goes after it (`queued: true`, provisional `messageId`). `GitError`: the worktree could not be
   * recreated (the branch no longer exists).
   */
  success: Schema.Struct({ messageId: Schema.String, queued: Schema.Boolean }),
  error: Schema.Union([NotFound, ProviderNotInstalled, ProviderNotLoggedIn, Busy, GitError]),
});

/** Stops the running turn. The thread goes back to `idle` with an `interrupted` marker. No turn: nothing. */
export const TurnInterruptRpc = Rpc.make("turn.interrupt", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: Schema.Struct({}),
  error: NotFound,
});

export const MessageRpcs = RpcGroup.make(MessageSendRpc, TurnInterruptRpc);
