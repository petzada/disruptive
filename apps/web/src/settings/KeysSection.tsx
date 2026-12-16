/**
 * Ajustes › Chaves (spec m1/08): the Anthropic API key, optional, in the OS keyring through the
 * desktop vault. The value goes in once and never comes back to the UI: after saving, only "saved"
 * and its last 4 characters show (kept by the UI when it saved the key).
 */
import { useI18n } from "@disruptive/i18n";
import { Button, Icon, Input } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, Match, onSettled, Show, Switch, useContext } from "solid-js";
import { VaultSection } from "../bots/Vault.tsx";
import { InboxContext } from "../lib/bots/conversation.ts";
import type { Vault } from "../lib/bots/vault.ts";
import { clearKeyHint, keyHint, loadKeyHint, saveKeyHint } from "../lib/prefs/keyHints.ts";
import { browserStore, type KeyValueStore } from "../lib/prefs/storage.ts";
import { useProjects } from "../lib/projects/store.ts";
import { ANTHROPIC_KEY_ACCOUNT } from "./api.ts";
import { SetRow, SetSection } from "./parts.tsx";
import { useSettings } from "./store.ts";

type KeyState = "checking" | "absent" | "present" | "failed";

// Only desktop settings own the ADE project list. Keep the shared DM bundle free of native dependencies.
export function DesktopVault(props: { vault: Vault }) {
  const projects = useProjects();
  return <VaultSection vault={props.vault} projects={projects.ordered()} />;
}

export function KeysSection(props: { readonly storage?: KeyValueStore | undefined }): JSX.Element {
  const i18n = useI18n();
  const settings = useSettings();
  const inbox = useContext(InboxContext);
  const vault = settings.vault;
  const storage = () => props.storage ?? browserStore();
  const labelId = `set-key-${createUniqueId()}`;
  const [state, setState] = createSignal<KeyState>("checking");
  const [hint, setHint] = createSignal<string | undefined>(loadKeyHint(storage(), ANTHROPIC_KEY_ACCOUNT));
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal<string | undefined>(undefined);

  onSettled(() => {
    if (vault === undefined) return;
    vault.has(ANTHROPIC_KEY_ACCOUNT).then(
      (present) => setState(present ? "present" : "absent"),
      () => setState("failed"),
    );
  });

  const save = async () => {
    const value = draft().trim();
    if (vault === undefined || value === "") return;
    setBusy(true);
    setFailure(undefined);
    try {
      await vault.set(ANTHROPIC_KEY_ACCOUNT, value);
      const last = keyHint(value);
      saveKeyHint(storage(), ANTHROPIC_KEY_ACCOUNT, last);
      setHint(last === "" ? undefined : last);
      setState("present");
      setEditing(false);
    } catch {
      setFailure(i18n.t("settings.keys.anthropic.saveFailed"));
    } finally {
      // The typed key leaves the page's memory either way.
      setDraft("");
      setBusy(false);
    }
  };

  const remove = async () => {
    if (vault === undefined) return;
    setBusy(true);
    setFailure(undefined);
    try {
      await vault.remove(ANTHROPIC_KEY_ACCOUNT);
      clearKeyHint(storage(), ANTHROPIC_KEY_ACCOUNT);
      setHint(undefined);
      setState("absent");
    } catch {
      setFailure(i18n.t("settings.keys.anthropic.removeFailed"));
    } finally {
      setBusy(false);
    }
  };

  const form = () => (
    <form
      class="set-key-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Input
        mono
        type="password"
        aria-labelledby={labelId}
        autocomplete="off"
        spellcheck={false}
        placeholder={i18n.t("settings.keys.anthropic.placeholder")}
        value={draft()}
        maxlength={1024}
        error={failure()}
        onInput={(event) => setDraft(event.currentTarget.value)}
      />
      <Button type="submit" size="sm" variant="primary" loading={busy()} disabled={draft().trim() === ""}>
        {i18n.t("settings.keys.anthropic.save")}
      </Button>
      <Show when={state() === "present"}>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setDraft("");
            setFailure(undefined);
            setEditing(false);
          }}
        >
          {i18n.t("settings.cancel")}
        </Button>
      </Show>
    </form>
  );

  return (
    <>
      <h1 class="set-title">{i18n.t("settings.keys.title")}</h1>
      <p class="muted set-lead">{i18n.t("settings.keys.intro")}</p>
      <Show when={inbox?.vault}>{(api) => <DesktopVault vault={api()} />}</Show>
      <SetSection title={i18n.t("settings.keys.anthropic.section")}>
        <SetRow
          titleId={labelId}
          title={i18n.t("settings.keys.anthropic.label")}
          caption={i18n.t("settings.keys.anthropic.help")}
          stacked
        >
          <Switch>
            <Match when={vault === undefined}>
              <div class="notice set-notice">
                <Icon name="lock" />
                <span class="notice-text">{i18n.t("settings.keys.desktopOnly")}</span>
              </div>
            </Match>
            <Match when={state() === "checking"}>
              <p class="muted">{i18n.t("ui.loading")}</p>
            </Match>
            <Match when={state() === "failed"}>
              <div class="notice danger set-notice" role="alert">
                <Icon name="alert-circle" />
                <span class="notice-text">{i18n.t("settings.keys.anthropic.readFailed")}</span>
              </div>
            </Match>
            <Match when={state() === "present" && !editing()}>
              <div class="saved-key">
                <Icon name="key" />
                <span class="set-saved-text">
                  {i18n.t("settings.keys.anthropic.saved")}
                  <Show when={hint()}>{(last) => <span class="secret"> •••• {last()}</span>}</Show>
                </span>
                <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                  {i18n.t("settings.keys.anthropic.replace")}
                </Button>
                <Button size="sm" variant="ghost" destructive loading={busy()} onClick={() => void remove()}>
                  {i18n.t("settings.keys.anthropic.remove")}
                </Button>
              </div>
              <Show when={failure()}>
                {(message) => (
                  <p class="set-error" role="alert">
                    {message()}
                  </p>
                )}
              </Show>
            </Match>
            <Match when={true}>{form()}</Match>
          </Switch>
        </SetRow>
      </SetSection>
    </>
  );
}
