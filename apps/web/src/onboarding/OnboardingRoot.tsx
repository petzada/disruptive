/**
 * Mounts the first run in the shell (issue 1.8.1): one `Onboarding` for the shell — settings,
 * providers and the live VPS pairing — shared with the sidebar
 * strip, and the first run itself over the shell body while it is open.
 */
import type { Project } from "@disruptive/contracts";
import { useLocation, useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { onCleanup, onSettled, Show } from "solid-js";

import { newThreadPath } from "../issues/route.ts";
import { useAde } from "../lib/ade/context.ts";
import { followEvents } from "../lib/ade/events.ts";
import { useBots } from "../lib/bots/store.ts";
import { isOnboardingPath } from "../lib/onboarding/state.ts";
import { adeOnboardingApi, createOnboarding, OnboardingProvider } from "../lib/onboarding/store.ts";
import { useProjects } from "../lib/projects/store.ts";
import { adeSettingsApi } from "../settings/api.ts";
import { createSettingsController } from "../settings/store.ts";
import { FirstRunHost } from "./FirstRun.tsx";

export function OnboardingRoot(props: { readonly children?: JSX.Element }): JSX.Element {
  const ade = useAde();
  const projects = useProjects();
  const location = useLocation();
  const navigate = useNavigate();
  const client = ade.client;
  const settings = createSettingsController(client === undefined ? undefined : adeSettingsApi(client));
  const bots = useBots();
  const onboarding = createOnboarding({
    paired: () => bots?.state.status === "paired",
    settings,
    api: client === undefined ? undefined : adeOnboardingApi(client),
    projectsLoaded: () => projects.state.status === "ready",
    projectCount: () => projects.ordered().length,
    pathname: () => location.pathname,
  });

  if (client !== undefined) {
    const follower = followEvents(client, {
      resyncOnReconnect: true,
      onEvent: (event) => settings.handleEvent(event),
      resync: () => settings.load(),
    });
    onCleanup(() => follower.stop());
  }
  // After mount: Solid does not allow writes to the store while the component is being created.
  onSettled(() => {
    void settings.load();
    void settings.loadProviders(false);
  });

  const onFinish = (project: Project | undefined) => {
    if (project !== undefined) navigate(newThreadPath(project.id));
    else if (isOnboardingPath(location.pathname)) navigate("/");
  };

  return (
    <OnboardingProvider onboarding={onboarding}>
      {props.children}
      <Show when={onboarding.open()}>
        <FirstRunHost onFinish={onFinish} projects={projects.ordered()} />
      </Show>
    </OnboardingProvider>
  );
}
