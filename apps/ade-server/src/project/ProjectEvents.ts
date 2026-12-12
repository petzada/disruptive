/**
 * Live events of projects, for the future `events.subscribe` (docs/contracts/ade-rpc.md §Eventos).
 *
 * Two kinds:
 * - durable (`project.added`, `project.updated`, `project.removed`): `ProjectService` writes them to the
 *   `EventStore` in the same transaction as the `projects` row, then calls `publish` with the stored
 *   event, which already has its `seq`;
 * - ephemeral (`clone.progress`, `git.progress`): not stored, `seq` is `null`, and a client that reconnects does not
 *   get them again (they only matter while the clone runs).
 *
 * `events.subscribe` will read the log with `EventStore.readFrom(fromSeq)` and then follow `subscribe`
 * (subscribing before the read and skipping `seq`s already sent, so nothing falls in the gap).
 */
import type { CloneProgress, Project } from "@disruptive/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";

import type { StoredEvent } from "../persistence/EventStore.ts";

/** Durable project events, as written to the `EventStore` (`type` + `payload`). */
export type ProjectEvent =
  | { readonly type: "project.added"; readonly payload: { readonly project: Project } }
  | { readonly type: "project.updated"; readonly payload: { readonly project: Project } }
  | { readonly type: "project.removed"; readonly payload: { readonly id: string } };

/** An event as the UI will receive it. `seq` is `null` for ephemeral events. */
export interface LiveEvent {
  readonly seq: number | null;
  /** ISO 8601 UTC. */
  readonly at: string;
  readonly type: string;
  readonly payload: unknown;
}

export interface ProjectEventsShape {
  /** Broadcasts a durable event that is already in the `EventStore`. */
  readonly publish: (event: StoredEvent) => Effect.Effect<void>;
  /** Broadcasts a `clone.progress` (not stored). */
  readonly publishCloneProgress: (progress: CloneProgress) => Effect.Effect<void>;
  /** Broadcasts another ephemeral event (not stored, `seq: null`), e.g. `git.progress`. */
  readonly publishEphemeral: (type: string, payload: unknown) => Effect.Effect<void>;
  /** Live events from now on, until the scope closes. */
  readonly subscribe: Effect.Effect<PubSub.Subscription<LiveEvent>, never, Scope.Scope>;
}

export class ProjectEvents extends Context.Service<ProjectEvents, ProjectEventsShape>()(
  "disruptive/ade/ProjectEvents",
) {}

export const make = Effect.gen(function* () {
  const pubsub = yield* PubSub.unbounded<LiveEvent>();
  return ProjectEvents.of({
    publish: (event) =>
      PubSub.publish(pubsub, { seq: event.seq, at: event.at, type: event.type, payload: event.payload }).pipe(
        Effect.asVoid,
      ),
    publishCloneProgress: (progress) =>
      Effect.gen(function* () {
        const at = new Date(yield* Clock.currentTimeMillis).toISOString();
        yield* PubSub.publish(pubsub, { seq: null, at, type: "clone.progress", payload: progress });
      }),
    publishEphemeral: (type, payload) =>
      Effect.gen(function* () {
        const at = new Date(yield* Clock.currentTimeMillis).toISOString();
        yield* PubSub.publish(pubsub, { seq: null, at, type, payload });
      }),
    subscribe: PubSub.subscribe(pubsub),
  });
});

export const layer: Layer.Layer<ProjectEvents> = Layer.effect(ProjectEvents, make);
