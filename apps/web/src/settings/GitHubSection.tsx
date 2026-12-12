/**
 * Ajustes › GitHub (spec m1/08): where the token comes from (`github.authStatus`), Trocar (paste a
 * token: `github.setToken`, checked on GitHub before it is saved) and Desconectar
 * (`github.clearToken`). The pasted token is sent once and never shown again.
 */
import type { GitHubAuthSource } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, Input } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, Match, onSettled, Show, Switch } from "solid-js";

import { SetRow, SetSection } from "./parts.tsx";
import { useSettings } from "./store.ts";

export function GitHubSection(): JSX.Element {
  const i18n = useI18n();
  const settings = useSettings();
  const tokenId = `set-gh-token-${createUniqueId()}`;
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [done, setDone] = createSignal<string | undefined>(undefined);

  onSettled(() => {
    if (settings.state.githubStatus === "idle") void settings.loadGitHub();
  });

  const status = () => settings.state.github;
  const source = (): GitHubAuthSource | null | undefined => status()?.source;
  /** A token from GH_TOKEN or `gh` wins over a pasted one: pasting there would change nothing. */
  const external = () => source() === "env" || source() === "gh";
  const showForm = () => !external() && (source() === null || editing());
  const failure = () => {
    const current = settings.state.githubFailure;
    if (current === undefined) return undefined;
    if (current.key === "errors.GitHubError" && current.vars.status === 401)
      return i18n.t("settings.github.refusedToken");
    return i18n.t(current.key as TranslationKey, current.vars);
  };

  const connect = async () => {
    const token = draft().trim();
    if (token === "") return;
    setBusy(true);
    setDone(undefined);
    const login = await settings.connectGitHub(token);
    // The token leaves the page's memory either way.
    setDraft("");
    setBusy(false);
    if (login !== undefined) {
      setEditing(false);
      setDone(i18n.t("settings.github.connected", { login }));
    }
  };

  const disconnect = async () => {
    setBusy(true);
    setDone(undefined);
    const ok = await settings.disconnectGitHub();
    setBusy(false);
    if (ok) setDone(i18n.t("settings.github.disconnected"));
  };

  return (
    <>
      <h1 class="set-title">{i18n.t("settings.github.title")}</h1>
      <p class="muted set-lead">{i18n.t("settings.github.intro")}</p>
      <Show
        when={settings.api !== undefined}
        fallback={
          <div class="notice set-notice">
            <Icon name="plug-x" />
            <span class="notice-text">{i18n.t("settings.unavailable")}</span>
          </div>
        }
      >
        <div class="acards">
          <section class="acard" aria-label={i18n.t("settings.github.title")}>
            <div class="acard-head">
              <span class="logo" aria-hidden="true">
                <Icon name="brand-github" />
              </span>
              <div class="meta">
                <b>
                  <Switch fallback={i18n.t("settings.github.notConnected")}>
                    <Match when={settings.state.githubStatus === "loading" && status() === undefined}>
                      {i18n.t("ui.loading")}
                    </Match>
                    <Match when={status()?.login}>
                      {(login) => i18n.t("settings.github.connectedAs", { login: login() })}
                    </Match>
                    <Match when={source() !== null && source() !== undefined}>
                      {i18n.t("settings.github.tokenRefused")}
                    </Match>
                  </Switch>
                </b>
                <Show when={source()}>
                  {(from) => <span class="cap">{i18n.t(`settings.github.source.${from()}` as TranslationKey)}</span>}
                </Show>
              </div>
              <Show when={status()?.login !== undefined}>
                <span class="st ok" role="status">
                  <Icon name="circle-check" />
                  {i18n.t("settings.github.ok")}
                </span>
              </Show>
              <Show when={source() === "keyring" && !editing()}>
                <Button size="sm" variant="secondary" disabled={busy()} onClick={() => setEditing(true)}>
                  {i18n.t("settings.github.replace")}
                </Button>
                <Button size="sm" variant="ghost" destructive loading={busy()} onClick={() => void disconnect()}>
                  {i18n.t("settings.github.disconnect")}
                </Button>
              </Show>
            </div>
            <Show when={status()?.scopes}>
              {(scopes) => (
                <p class="cap set-card-line">{i18n.t("settings.github.scopes", { scopes: scopes().join(", ") })}</p>
              )}
            </Show>
            <Show when={external()}>
              <div class="notice">
                <Icon name="info-circle" />
                <span class="notice-text">{i18n.t(`settings.github.external.${source()}` as TranslationKey)}</span>
              </div>
            </Show>
          </section>
        </div>

        <Show when={done()}>
          {(message) => (
            <div class="notice success set-notice" role="status">
              <Icon name="circle-check" />
              <span class="notice-text">{message()}</span>
            </div>
          )}
        </Show>
        <Show when={settings.state.githubStatus === "failed" && settings.state.github === undefined}>
          <div class="notice danger set-notice" role="alert">
            <Icon name="alert-circle" />
            <span class="notice-text">{failure() ?? i18n.t("settings.github.statusFailed")}</span>
            <Button size="sm" variant="ghost" onClick={() => void settings.loadGitHub()}>
              {i18n.t("settings.retry")}
            </Button>
          </div>
        </Show>

        <Show when={showForm() && settings.state.github !== undefined}>
          <SetSection title={i18n.t("settings.github.token.section")}>
            <SetRow
              titleId={tokenId}
              title={i18n.t("settings.github.token.label")}
              caption={i18n.t("settings.github.token.help")}
              stacked
            >
              <form
                class="set-key-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void connect();
                }}
              >
                <Input
                  mono
                  type="password"
                  aria-labelledby={tokenId}
                  autocomplete="off"
                  spellcheck={false}
                  placeholder={i18n.t("settings.github.token.placeholder")}
                  value={draft()}
                  maxlength={512}
                  error={failure()}
                  onInput={(event) => setDraft(event.currentTarget.value)}
                />
                <Button type="submit" size="sm" variant="primary" loading={busy()} disabled={draft().trim() === ""}>
                  {i18n.t("settings.github.connect")}
                </Button>
                <Show when={editing()}>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setDraft("");
                      setEditing(false);
                    }}
                  >
                    {i18n.t("settings.cancel")}
                  </Button>
                </Show>
              </form>
            </SetRow>
          </SetSection>
        </Show>
      </Show>
    </>
  );
}
