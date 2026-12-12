/**
 * System notifications of every thread (spec m1/07: the CI failed or a review arrived; spec m1/02:
 * "PR mergeada; há mudanças locais"), only with the window out of focus. Renders nothing: it follows
 * the live feed for as long as the shell lives.
 */
import { useI18n } from "@disruptive/i18n";
import { onCleanup } from "solid-js";

import { useAde } from "../lib/ade/context.ts";
import { followEvents } from "../lib/ade/events.ts";
import { createNotifier, type SystemNotice, systemNotify, windowFocused } from "../lib/context/notify.ts";
import { useProjects } from "../lib/projects/store.ts";

export interface ThreadNotificationsProps {
  /** Shows a notice. Default: the system notification (Tauri plugin or the browser's API). */
  readonly show?: ((notice: SystemNotice) => void) | undefined;
}

export function ThreadNotifications(props: ThreadNotificationsProps): null {
  const i18n = useI18n();
  const ade = useAde();
  const client = ade.client;
  if (client === undefined) return null;
  let projects: ReturnType<typeof useProjects> | undefined;
  try {
    projects = useProjects();
  } catch {
    projects = undefined;
  }
  const threadTitle = (threadId: string): string | undefined => {
    for (const list of Object.values(projects?.state.threads ?? {})) {
      const thread = list.find((item) => item.id === threadId);
      if (thread !== undefined) return thread.title;
    }
    return undefined;
  };
  const notifier = createNotifier({
    t: i18n.t,
    focused: windowFocused,
    show: (notice) => (props.show ?? systemNotify)(notice),
    threadTitle,
  });
  // Live only: a notice is about now, never a replay of what happened while the app was closed.
  const follower = followEvents(client, {
    resyncOnReconnect: true,
    resync: async () => {},
    onEvent: (event) => {
      if (event.seq === null) notifier.handleEvent(event);
    },
  });
  onCleanup(() => follower.stop());
  return null;
}
