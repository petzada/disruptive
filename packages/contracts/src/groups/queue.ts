/**
 * `queue` group: the queue of a thread (spec m1/04 §Fila, ADR 0003 §Mensagens durante a execução).
 *
 * `message.send` with `delivery: "auto"` puts a message in the queue while a turn runs. When the turn
 * ends well, the first item goes as a new turn, and so on. A turn that ends with an error, interrupted,
 * or with an approval still pending pauses the queue (`pausedReason`), until `queue.resume`
 * ("Continuar"). An empty queue is never paused. Every change is broadcast as `queue.updated`, with the
 * same shape as `queue.list`.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { Busy, NotFound, ProviderNotInstalled, ProviderNotLoggedIn } from "../errors.ts";
import { Part, QueuedMessage } from "./thread.ts";

/** Why the queue waits: the user paused it, or the last turn ended with an error, interrupted, or with an approval pending. */
export const QueuePauseReason = Schema.Literals(["user", "error", "interrupted", "approval"]);
export type QueuePauseReason = typeof QueuePauseReason.Type;

/** The queue of a thread, in the order it will be sent. Also the payload of `queue.updated`. */
export const QueueState = Schema.Struct({
  threadId: Schema.String,
  queue: Schema.Array(QueuedMessage),
  paused: Schema.Boolean,
  pausedReason: Schema.optionalKey(QueuePauseReason),
});
export type QueueState = typeof QueueState.Type;

const QueueItem = { threadId: Schema.String, queuedId: Schema.String };

export const QueueListRpc = Rpc.make("queue.list", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: QueueState,
  error: NotFound,
});

/** Replaces the parts of an item (`text`, `image`, `fileRef`). */
export const QueueEditRpc = Rpc.make("queue.edit", {
  payload: Schema.Struct({ ...QueueItem, parts: Schema.Array(Part) }),
  success: Schema.Struct({}),
  error: NotFound,
});

export const QueueRemoveRpc = Rpc.make("queue.remove", {
  payload: Schema.Struct(QueueItem),
  success: Schema.Struct({}),
  error: NotFound,
});

/** Moves an item to `toIndex` (0 = first). An index past the end puts it last. */
export const QueueReorderRpc = Rpc.make("queue.reorder", {
  payload: Schema.Struct({ ...QueueItem, toIndex: Schema.Number }),
  success: Schema.Struct({}),
  error: NotFound,
});

/** Pauses the queue (`pausedReason: "user"`). The running turn goes on; nothing else is sent. */
export const QueuePauseRpc = Rpc.make("queue.pause", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: Schema.Struct({}),
  error: NotFound,
});

/** "Continuar": the queue runs again, and with the thread idle the first item goes at once. */
export const QueueResumeRpc = Rpc.make("queue.resume", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: Schema.Struct({}),
  error: NotFound,
});

/**
 * "Enviar agora" of an item: with a turn running, it is steered into that turn (`steered: true`); with
 * the thread idle, it starts a turn at once, even with the queue paused. It leaves the queue either way.
 * `Busy` when the provider does not take messages in the middle of the turn (the item stays).
 */
export const QueueSendNowRpc = Rpc.make("queue.sendNow", {
  payload: Schema.Struct(QueueItem),
  success: Schema.Struct({ messageId: Schema.String, steered: Schema.Boolean }),
  error: Schema.Union([NotFound, ProviderNotInstalled, ProviderNotLoggedIn, Busy]),
});

export const QueueRpcs = RpcGroup.make(
  QueueListRpc,
  QueueEditRpc,
  QueueRemoveRpc,
  QueueReorderRpc,
  QueuePauseRpc,
  QueueResumeRpc,
  QueueSendNowRpc,
);
