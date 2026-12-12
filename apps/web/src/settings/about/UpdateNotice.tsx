/**
 * The discreet notice of the shell (spec m1/08 §Atualização): starts the updater (first check a little
 * after opening, then every 6 h), tells it how many turns are running, and, with an update downloaded,
 * offers "Atualizar e reiniciar" in a thin bar under the title bar. With turns running, the restart
 * waits for them. "Depois" hides it for this version; Ajustes › Sobre keeps the button.
 */
import { useI18n } from "@disruptive/i18n";
import { Button, Icon, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, Match, onCleanup, Show, Switch } from "solid-js";

import { runningCount } from "../../lib/projects/state.ts";
import { useProjects } from "../../lib/projects/store.ts";
import { type UpdaterState, useUpdater } from "../../lib/updater/index.ts";
import "./about.css";

export function UpdateNotice(): JSX.Element {
  const projects = useProjects();
  return <UpdateNoticeView running={() => runningCount(Object.values(projects.state.threads).flat())} />;
}

/** The notice itself, with the count of running turns given (tests pass their own). */
export function UpdateNoticeView(props: { readonly running: () => number }): JSX.Element {
  const i18n = useI18n();
  const updater = useUpdater();
  const running = createMemo(() => props.running());
  createEffect(running, (count) => updater.controller.setRunningTurns(count));
  updater.controller.start();
  onCleanup(() => updater.controller.stop());

  const [dismissed, setDismissed] = createSignal<string | undefined>(undefined);
  const shown = createMemo(() => {
    const state = updater.state();
    if (state.kind === "ready") return dismissed() === state.version ? undefined : state;
    if (state.kind === "waiting" || state.kind === "installing") return state;
    return undefined;
  });

  return (
    <Show when={shown()}>
      {(state) => (
        <div class="banner about-banner" role="status">
          <Icon name="arrow-down" />
          <span>
            <Switch>
              <Match when={state().kind === "ready"}>
                {i18n.t("settings.about.update.notice", { version: state().version })}
              </Match>
              <Match when={waitingOf(state())}>
                {(waiting) =>
                  i18n.t("settings.about.update.waiting", { version: waiting().version, count: waiting().running })
                }
              </Match>
              <Match when={state().kind === "installing"}>
                {i18n.t("settings.about.update.installing", { version: state().version })}
              </Match>
            </Switch>
          </span>
          <span class="banner-spacer" />
          <Show when={state().kind === "ready"}>
            <Button size="sm" variant="ghost" onClick={() => setDismissed(state().version)}>
              {i18n.t("settings.about.update.noticeLater")}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void updater.controller.restart()}>
              {i18n.t("settings.about.update.restart")}
            </Button>
          </Show>
          <Show when={state().kind === "installing"}>
            <Spinner />
          </Show>
        </div>
      )}
    </Show>
  );
}

type Waiting = Extract<UpdaterState, { readonly kind: "waiting" }>;

const waitingOf = (state: UpdaterState): Waiting | undefined => (state.kind === "waiting" ? state : undefined);
