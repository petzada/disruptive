/**
 * `events` group: the live feed from the ade-server to the UI (docs/contracts/ade-rpc.md §Eventos).
 *
 * `events.subscribe({fromSeq})` is a stream: first the durable events of the log with `seq > fromSeq`,
 * oldest first, then the live ones, with no gap and no duplicate between the two. Ephemeral events
 * (`clone.progress`, `message.delta`...) come only live, with `seq: null`. The UI keeps the highest
 * `seq` it has seen and subscribes again with it after a reconnection.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import type { GitChanged } from "./diff.ts";
import type { GitShipProgress } from "./git.ts";
import type { PrUpdated } from "./pr.ts";
import type { CloneProgress, Project } from "./project.ts";
import type { SettingsState } from "./settings.ts";
import type { Thread } from "./thread.ts";

export const AdeEvent = Schema.Struct({
  /** Position in the log (`events.seq`). `null` for ephemeral events, which are never replayed. */
  seq: Schema.NullOr(Schema.Number),
  /** ISO 8601 UTC. */
  at: Schema.String,
  /** `project.added`, `thread.updated`, `clone.progress`... */
  type: Schema.String,
  /** Depends on `type` (see `AdeEventPayloads`). */
  payload: Schema.Unknown,
});
export type AdeEvent = typeof AdeEvent.Type;

/**
 * Payload of each event type the UI knows today. The wire keeps `payload` open (`unknown`), so new
 * types (messages, turns, approvals...) can be added on the server without breaking older clients.
 */
export interface AdeEventPayloads {
  readonly "project.added": { readonly project: Project };
  readonly "project.updated": { readonly project: Project };
  readonly "project.removed": { readonly id: string };
  readonly "thread.created": { readonly thread: Thread };
  readonly "thread.updated": { readonly thread: Thread };
  /** Durable, right after the `thread.updated` of the archiving. */
  readonly "thread.archived": {
    readonly thread: Thread;
    readonly reason: "manual" | "merged";
    readonly worktreeRemoved: boolean;
  };
  /** Ephemeral: something the UI may show as a system notification (only with the window unfocused). */
  readonly notification: {
    readonly level: "info" | "warning" | "error";
    readonly titleKey: string;
    readonly bodyKey: string;
    readonly vars: Readonly<Record<string, string | number>>;
    readonly threadId?: string;
  };
  /** Durable: a compaction started (spec m1/04 §Compactação). Messages sent meanwhile go to the queue. */
  readonly "thread.compacting": {
    readonly threadId: string;
    readonly trigger: "auto" | "manual";
    readonly tokensBefore?: number;
  };
  /** Durable: the compaction ended; the `compacted` marker is the message `messageId`. */
  readonly "thread.compacted": {
    readonly threadId: string;
    readonly messageId: string;
    readonly tokensBefore?: number;
    readonly tokensAfter: number;
  };
  /** Durable: the compaction failed; the thread and its session stay as they were. */
  readonly "thread.compactFailed": { readonly threadId: string; readonly message: string };
  /** Ephemeral: output of the worktree setup as it comes. */
  readonly "thread.setupOutput": { readonly threadId: string; readonly data: string };
  readonly "clone.progress": CloneProgress;
  readonly "git.progress": GitShipProgress;
  readonly "pr.updated": PrUpdated;
  readonly "git.changed": GitChanged;
  /** Ephemeral: `settings.update` changed the Ajustes (any client); the whole new state. */
  readonly "settings.updated": SettingsState;
}

export const EventsSubscribeRpc = Rpc.make("events.subscribe", {
  payload: Schema.Struct({
    /**
     * Highest `seq` already seen: the stream starts with the durable events after it. `0` replays the
     * whole log. Absent: live events only (the UI loads `project.list`/`thread.list` instead).
     */
    fromSeq: Schema.optionalKey(Schema.Number),
  }),
  success: AdeEvent,
  stream: true,
});

export const EventsRpcs = RpcGroup.make(EventsSubscribeRpc);
