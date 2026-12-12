/**
 * Ajustes › Sobre › Versão: the version of the app and "Procurar atualizações", with every state of
 * the updater (spec m1/08 §Atualização; screen 12, state "atualizacao"). The status line is a polite
 * live region; the release notes are external text and show as plain text.
 */
import { useI18n } from "@disruptive/i18n";
import { Button, Icon, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, Match, onSettled, Show, Switch } from "solid-js";

import { appVersion, type UpdaterState, useUpdater } from "../../lib/updater/index.ts";

/** Percent of the download, when the server said the size. */
export function downloadPercent(state: UpdaterState): number | undefined {
  if (state.kind !== "downloading" || state.total === undefined || state.total <= 0) return undefined;
  return Math.min(100, Math.floor((state.downloaded / state.total) * 100));
}

export function UpdateRow(props: { readonly version?: (() => Promise<string>) | undefined }): JSX.Element {
  const i18n = useI18n();
  const updater = useUpdater();
  const state = updater.state;
  const [version, setVersion] = createSignal<string | undefined>(undefined);
  const titleId = `about-app-${createUniqueId()}`;
  onSettled(() => {
    let alive = true;
    (props.version ?? appVersion)().then(
      (value) => {
        if (alive) setVersion(value);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  });

  const busy = createMemo(() => {
    const kind = state().kind;
    return kind === "checking" || kind === "available" || kind === "downloading" || kind === "installing";
  });
  const percent = createMemo(() => downloadPercent(state()));
  const notes = createMemo(() => {
    const current = state();
    if (current.kind !== "available" && current.kind !== "downloading" && current.kind !== "ready") return undefined;
    const text = current.notes?.trim();
    return text === undefined || text === "" ? undefined : { version: current.version, text };
  });

  return (
    <div class="set-row about-update">
      <div class="set-meta">
        <b id={titleId}>{i18n.t("settings.about.app")}</b>
        <span class="cap">
          <Show when={version()} fallback={i18n.t("ui.loading")}>
            {(value) => i18n.t("settings.about.appVersion", { version: value() })}
          </Show>
        </span>
        <p class="about-status" role="status" aria-live="polite">
          <Switch>
            <Match when={state().kind === "idle"}>{i18n.t("settings.about.update.idle")}</Match>
            <Match when={state().kind === "checking"}>
              <Spinner />
              <span>{i18n.t("settings.about.update.checking")}</span>
            </Match>
            <Match when={state().kind === "upToDate"}>
              <Icon name="circle-check" class="about-ok" />
              <span>{i18n.t("settings.about.update.upToDate")}</span>
            </Match>
            <Match when={stateOf(state(), "available")}>
              {(current) => (
                <>
                  <Spinner />
                  <span>{i18n.t("settings.about.update.available", { version: current().version })}</span>
                </>
              )}
            </Match>
            <Match when={stateOf(state(), "downloading")}>
              {(current) => (
                <span>
                  <Show
                    when={percent()}
                    fallback={i18n.t("settings.about.update.downloading", { version: current().version })}
                  >
                    {(value) =>
                      i18n.t("settings.about.update.downloadingPercent", {
                        version: current().version,
                        percent: value(),
                      })
                    }
                  </Show>
                </span>
              )}
            </Match>
            <Match when={stateOf(state(), "ready")}>
              {(current) => (
                <>
                  <Icon name="arrow-down" class="about-ok" />
                  <span>{i18n.t("settings.about.update.ready", { version: current().version })}</span>
                </>
              )}
            </Match>
            <Match when={stateOf(state(), "waiting")}>
              {(current) => (
                <>
                  <Icon name="clock-hour-4" />
                  <span>
                    {i18n.t("settings.about.update.waiting", { version: current().version, count: current().running })}
                  </span>
                </>
              )}
            </Match>
            <Match when={stateOf(state(), "installing")}>
              {(current) => (
                <>
                  <Spinner />
                  <span>{i18n.t("settings.about.update.installing", { version: current().version })}</span>
                </>
              )}
            </Match>
            <Match when={stateOf(state(), "error")}>
              {(current) => (
                <>
                  <Icon name="alert-triangle" class="about-danger" />
                  <span>
                    {i18n.t(`settings.about.update.error.${current().step}`)}
                    <Show when={current().message !== ""}>
                      {" "}
                      <span class="about-detail">
                        {i18n.t("settings.about.update.errorDetail", { message: current().message })}
                      </span>
                    </Show>
                  </span>
                </>
              )}
            </Match>
            <Match when={stateOf(state(), "unavailable")}>
              {(current) => (
                <>
                  <Icon name="info-circle" />
                  <Show
                    when={current().reason === "noKey"}
                    fallback={<span>{i18n.t("settings.about.update.browser")}</span>}
                  >
                    <span>
                      {i18n.t("settings.about.update.noKey")}{" "}
                      <span class="about-detail">{i18n.t("settings.about.update.noKeyDetail")}</span>
                    </span>
                  </Show>
                </>
              )}
            </Match>
          </Switch>
        </p>
        <Show when={state().kind === "downloading"}>
          <div
            class={["about-meter", { indeterminate: percent() === undefined }]}
            role="progressbar"
            aria-label={i18n.t("settings.about.update.progress")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent()}
          >
            <i style={{ width: `${percent() ?? 40}%` }} />
          </div>
        </Show>
        <Show when={notes()}>
          {(current) => (
            <div class="about-notes">
              <b>{i18n.t("settings.about.update.notes", { version: current().version })}</b>
              <p>{current().text}</p>
            </div>
          )}
        </Show>
      </div>
      <div class="set-control">
        <Switch>
          <Match when={state().kind === "unavailable"}>{null}</Match>
          <Match when={state().kind === "ready"}>
            <Button size="sm" variant="secondary" onClick={() => void updater.controller.restart()}>
              {i18n.t("settings.about.update.restart")}
            </Button>
          </Match>
          <Match when={state().kind === "waiting"}>{null}</Match>
          <Match when={state().kind === "error"}>
            <Button size="sm" variant="ghost" icon="refresh" onClick={() => void updater.controller.check()}>
              {i18n.t("settings.about.update.retry")}
            </Button>
          </Match>
          <Match when>
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              loading={busy()}
              disabled={busy()}
              onClick={() => void updater.controller.check()}
            >
              {i18n.t("settings.about.update.check")}
            </Button>
          </Match>
        </Switch>
      </div>
    </div>
  );
}

/** Narrows the state for `<Match>`: the state when it is of `kind`, else `undefined`. */
function stateOf<K extends UpdaterState["kind"]>(
  state: UpdaterState,
  kind: K,
): Extract<UpdaterState, { kind: K }> | undefined {
  return state.kind === kind ? (state as Extract<UpdaterState, { kind: K }>) : undefined;
}
