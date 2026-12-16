/**
 * Desktop provider of the ADE requests store (spec M3-07 [3.7.2]). Apart from `pending.ts` so the PWA, which
 * renders the same Decisões screen, never bundles the ADE client.
 */
import { createComponent, createEffect, onCleanup, type Element as SolidElement } from "solid-js";
import { useAde } from "../ade/context.ts";
import { followEvents } from "../ade/events.ts";
import { failureOf, useProjects } from "../projects/store.ts";
import { type AdePending, AdePendingContext, adePort, createAdePending } from "./pending.ts";

export interface AdePendingProviderProps {
  /** A controller to share (tests). By default one is created over `useAde().client` and `useProjects()`. */
  readonly pending?: AdePending;
  readonly children?: SolidElement;
}

/** Mount inside `<AdeProvider>` and `<ProjectsProvider>`. Follows the live feed for as long as it lives. */
export function AdePendingProvider(props: AdePendingProviderProps): SolidElement {
  const pending = props.pending ?? createDefault();
  return createComponent(AdePendingContext, {
    value: pending,
    get children() {
      return props.children;
    },
  });
}

function createDefault(): AdePending {
  const ade = useAde();
  const projects = useProjects();
  const client = ade.client;
  const threads = () => Object.values(projects.state.threads).flat();
  const pending = createAdePending({
    port: client === undefined ? undefined : adePort(client),
    online: () => ade.state() === "open",
    threads,
    failure: failureOf,
  });
  if (client !== undefined) {
    const follower = followEvents(client, {
      resyncOnReconnect: true,
      resync: () => pending.sync(),
      onEvent: (event) => pending.applyEvent(event),
    });
    onCleanup(() => follower.stop());
  }
  // A thread that starts or stops waiting (sidebar snapshot or event) is read again.
  createEffect(
    () =>
      threads()
        .filter((thread) => thread.status === "waiting")
        .map((thread) => thread.id)
        .sort()
        .join(","),
    () => {
      void pending.sync();
    },
  );
  return pending;
}
