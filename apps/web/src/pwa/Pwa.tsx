import { useI18n } from "@disruptive/i18n";
import { BotFace, Button, Icon, Spinner } from "@disruptive/ui";
import { createMemo, createSignal, For, Match, onCleanup, onSettled, Show, Switch } from "solid-js";
import type { DeviceCreated } from "../../../../packages/contracts/src/bots/devices.ts";
import { DmPage } from "../bots/Conversation.tsx";
import { DecisionsPage } from "../bots/DecisionsPage.tsx";
import { botPresence } from "../lib/bots/api.ts";
import { BotApprovalsProvider } from "../lib/bots/approvals.ts";
import { InboxContext } from "../lib/bots/conversation.ts";
import { DecisionsProvider, OpenDecisionsContext } from "../lib/bots/decisions.ts";
import { DEVICE_LABEL_MAX_LENGTH } from "../lib/bots/input.ts";
import { BotRosterProvider } from "../lib/bots/roster.ts";
import { device, forget, pair, takePairingLink } from "./device.ts";
import { createPushController } from "./push.ts";
import { connect } from "./transport.ts";

export function Pwa() {
  const i18n = useI18n();
  const [session, setSession] = createSignal<DeviceCreated>();
  const [busy, setBusy] = createSignal(true);
  const [error, setError] = createSignal<"pwa.storage" | "pwa.revoked" | "pwa.invalid">();
  // Link do QR (#351): `/bots/#pair=<código>`. O código sai da barra de endereço antes de tudo e só preenche o campo.
  const linked = takePairingLink();
  onSettled(() => {
    void device()
      .then((value) => setSession(value))
      .catch(() => setError("pwa.storage"))
      .finally(() => setBusy(false));
  });
  async function submit(form: HTMLFormElement) {
    if (busy()) return;
    const code = form.querySelector<HTMLInputElement>('input[name="code"]');
    const label = form.querySelector<HTMLInputElement>('input[name="label"]');
    if (!code || !label) return;
    setBusy(true);
    setError(undefined);
    try {
      const value = await pair(code.value, label.value);
      if (value) setSession(value);
      else setError("pwa.invalid");
    } catch {
      setError("pwa.storage");
    } finally {
      setBusy(false);
    }
  }
  async function revoke(id: string) {
    setSession(undefined);
    setBusy(true);
    try {
      await forget(id);
      setError("pwa.revoked");
    } catch {
      setError("pwa.storage");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Show
      when={session()}
      fallback={
        <main class="pairing">
          <form
            autocomplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              void submit(event.currentTarget);
            }}
          >
            <h1>{i18n.t("pwa.pair")}</h1>
            <p>{i18n.t("pwa.confirm", { origin: location.origin })}</p>
            <Show when={linked}>
              <p role="status">{i18n.t("pwa.fromLink")}</p>
            </Show>
            <label>
              {i18n.t("pwa.label")}
              <input
                class="text"
                required
                name="label"
                maxlength={DEVICE_LABEL_MAX_LENGTH}
                autofocus={linked !== undefined}
              />
            </label>
            <label>
              {i18n.t("pwa.code")}
              <input
                class="text"
                required
                name="code"
                maxlength={1024}
                autocapitalize="off"
                spellcheck={false}
                value={linked ?? ""}
              />
            </label>
            <p>{i18n.t("pwa.install")}</p>
            <Show when={error()}>{(key) => <p role="alert">{i18n.t(key())}</p>}</Show>
            <Button type="submit" variant="primary" loading={busy()}>
              {i18n.t("pwa.pair")}
            </Button>
            <a href="/" target="_blank" rel="noopener noreferrer">
              {i18n.t("pwa.owner")}
            </a>
          </form>
        </main>
      }
    >
      {(value) => <Workspace token={value().token} revoked={() => void revoke(value().deviceId)} />}
    </Show>
  );
}

function Workspace(props: { token: string; revoked: () => void }) {
  const i18n = useI18n();
  const { roster, inbox, approvals: approvalStore, decisions, dispose } = connect(props.token, props.revoked);
  const push = createPushController({
    token: props.token,
    online: () => roster.state.connection === "connected",
    revoked: props.revoked,
  });
  const [path, setPath] = createSignal(location.pathname);
  const selected = createMemo(() =>
    path().startsWith("/bots/dm/") ? roster.byId(path().slice("/bots/dm/".length)) : undefined,
  );
  const list = () => path() === "/bots/";
  // Decisões; the M2 path of the screen still opens it.
  const approvals = () => path() === "/bots/decisions" || path() === "/bots/approvals";
  const pendingCount = () => decisions.pendingCount();
  const state = roster.state;
  const sync = () => {
    setPath(location.pathname);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(list() ? "nav" : "main")?.focus());
  };
  const navigate = (target: string) => {
    history.pushState(null, "", target);
    sync();
  };
  window.addEventListener("popstate", sync);
  onCleanup(() => {
    window.removeEventListener("popstate", sync);
    dispose();
  });
  return (
    <BotRosterProvider controller={roster}>
      <BotApprovalsProvider controller={approvalStore}>
        <DecisionsProvider controller={decisions}>
          <OpenDecisionsContext value={() => navigate("/bots/decisions")}>
            <InboxContext value={inbox}>
              <div class="pwa" data-list={list() ? "yes" : "no"}>
                <nav tabindex="-1" aria-label={i18n.t("bots.sidebar.title")}>
                  <h1>{i18n.t("vpsWeb.title")}</h1>
                  <button
                    type="button"
                    aria-current={approvals() ? "page" : undefined}
                    onClick={() => navigate("/bots/decisions")}
                  >
                    <Icon name="hand-stop" />
                    {i18n.t("pwa.approvals")}
                    <Show when={pendingCount() > 0}>
                      <span class="count ap-count-warn">{pendingCount()}</span>
                    </Show>
                  </button>
                  <Show when={push.state() !== "unsupported"}>
                    <div class="pwa-push">
                      <Switch>
                        <Match when={push.state() === "default"}>
                          <button
                            type="button"
                            disabled={push.busy() || state.connection !== "connected"}
                            onClick={() => void push.enable()}
                          >
                            <Icon name="bolt" />
                            <span>{i18n.t("pwa.push.enable")}</span>
                          </button>
                        </Match>
                        <Match when={push.state() === "enabled"}>
                          <button
                            type="button"
                            disabled={push.busy()}
                            aria-label={i18n.t("pwa.push.disable")}
                            onClick={() => void push.disable()}
                          >
                            <Icon name="circle-check" />
                            <span class="ellipsis">
                              <b>{i18n.t("pwa.push.disable")}</b>
                              <small>{i18n.t("pwa.push.active")}</small>
                            </span>
                          </button>
                        </Match>
                        <Match when={push.state() === "denied"}>
                          <p class="pwa-push-note" role="status">
                            <Icon name="ban" />
                            <span>{i18n.t("pwa.push.denied")}</span>
                          </p>
                        </Match>
                      </Switch>
                      <Show when={push.error()}>
                        {(key) => (
                          <p class="pwa-push-error" role="alert">
                            {i18n.t(key())}
                          </p>
                        )}
                      </Show>
                    </div>
                  </Show>
                  <h2>{i18n.t("bots.sidebar.title")}</h2>
                  <Show when={state.connection !== "connected"}>
                    <p role="status">
                      {i18n.t(state.connection === "offline" ? "bots.sidebar.offlineNote" : "pwa.connecting")}
                    </p>
                  </Show>
                  <Show when={state.status === "ready" && !state.items.length}>
                    <p>{i18n.t("bots.sidebar.empty")}</p>
                  </Show>
                  <For each={state.items} keyed={(bot) => bot.id}>
                    {(bot) => (
                      <button
                        type="button"
                        aria-current={selected()?.id === bot().id ? "page" : undefined}
                        onClick={() => navigate(`/bots/dm/${bot().id}`)}
                      >
                        <BotFace
                          color={bot().face.color}
                          accessory={bot().face.accessory}
                          state={botPresence(bot().status)}
                          size="lg"
                          decorative
                        />
                        <span class="ellipsis">
                          <b>{bot().name}</b>
                          <small>{i18n.t(`bots.status.${bot().status}`)}</small>
                        </span>
                      </button>
                    )}
                  </For>
                </nav>
                <main tabindex="-1" class="bot-dm-page">
                  <header class="thread-head">
                    <Button
                      variant="ghost"
                      icon="arrow-left"
                      aria-label={i18n.t("pwa.back")}
                      onClick={() => navigate("/bots/")}
                    />
                    <h1 class="thread-title ellipsis">
                      {approvals() ? i18n.t("pwa.approvals") : (selected()?.name ?? i18n.t("bots.sidebar.title"))}
                    </h1>
                  </header>
                  <Switch>
                    <Match when={approvals()}>
                      <DecisionsPage
                        embedded
                        pwa
                        onOpenBot={(botId) => navigate(`/bots/dm/${encodeURIComponent(botId)}`)}
                      />
                    </Match>
                    <Match when={selected()}>{(bot) => <DmPage pwa bot={bot()} />}</Match>
                    <Match when={!list() && state.connection !== "connected"}>
                      <p class="notice" role="status">
                        {i18n.t(state.connection === "offline" ? "bots.sidebar.offlineNote" : "pwa.connecting")}
                      </p>
                    </Match>
                    <Match when={!list() && state.status === "ready"}>
                      <p role="alert">{i18n.t("bots.form.notFound")}</p>
                    </Match>
                    <Match when={list()}>
                      <div class="bot-empty-page">
                        <Icon name="robot" />
                        {i18n.t("pwa.choose")}
                      </div>
                    </Match>
                  </Switch>
                </main>
                <Show when={state.status === "loading" && !state.items.length}>
                  <div class="pwa-feedback">
                    <Spinner label={i18n.t("bots.sidebar.loading")} />
                  </div>
                </Show>
                <Show when={state.status === "error"}>
                  <div class="pwa-feedback" role="alert">
                    {i18n.t("bots.sidebar.loadFailed")}{" "}
                    <Button disabled={state.connection !== "connected"} onClick={() => void roster.load()}>
                      {i18n.t("bots.sidebar.retry")}
                    </Button>
                  </div>
                </Show>
              </div>
            </InboxContext>
          </OpenDecisionsContext>
        </DecisionsProvider>
      </BotApprovalsProvider>
    </BotRosterProvider>
  );
}
