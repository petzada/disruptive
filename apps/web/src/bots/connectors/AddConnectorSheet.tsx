/**
 * Folha "Adicionar servidor MCP" (tela 16, estados `adicionar` e `oauth`): abas Catálogo, URL e Comando (desabilitada
 * para bots, "disponível só na ADE"). O servidor sonda a URL e diz o próximo passo:
 *
 * - `ready`: o conector já está pronto e as ferramentas chegam sozinhas;
 * - `authorize`: a autorização OAuth abre no navegador do sistema e a folha espera o retorno ("esta tela continua
 *   sozinha"), ouvindo `connector.changed`; "Abrir de novo" pede uma URL nova (a anterior deixa de valer);
 * - `api_key`: o dono cola a chave, que vai direto para o Vault (finalidade `connector`) e nunca volta.
 *
 * Sem CIMD nem DCR no servidor de autorização, a autorização responde 409 com `manual_client_required` e a folha
 * pede o cliente OAuth do dono (id e segredo, também para o Vault). A mesma folha serve para "Reautorizar".
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Dialog, Icon, Input, Spinner, TabPanel, Tabs } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js";

import {
  type Connector,
  type ConnectorApi,
  type ConnectorPreset,
  connectorErrorCode,
  connectorFailure,
  normalizeConnectorUrl,
  safeAuthorizeUrl,
  suggestConnectorName,
  validConnectorName,
} from "../../lib/bots/connectors.ts";

export interface AddConnectorSheetProps {
  readonly open: boolean;
  readonly projectId: string;
  readonly projectName: string;
  readonly api: ConnectorApi;
  /** O conector como está agora na lista (atualizada pelos eventos ao vivo). */
  readonly current: (connectorId: string) => Connector | undefined;
  /** Reautorizar um conector que já existe: a folha começa esperando o navegador. */
  readonly resume?: Connector | undefined;
  readonly openUrl: (url: string) => void;
  readonly onClose: () => void;
  readonly onDone: (connector: Connector, message: TranslationKey) => void;
}

type Step = "choose" | "creating" | "waiting" | "apiKey" | "manualClient" | "saving" | "done";
type Tab = "catalog" | "url" | "command";

export function AddConnectorSheet(props: AddConnectorSheetProps): JSX.Element {
  const i18n = useI18n();
  const ids = createUniqueId();
  const [tab, setTab] = createSignal<Tab>("catalog");
  const [step, setStep] = createSignal<Step>("choose");
  const [presets, setPresets] = createSignal<readonly ConnectorPreset[]>([]);
  const [filter, setFilter] = createSignal("");
  const [presetId, setPresetId] = createSignal<string>();
  const [name, setName] = createSignal("");
  const [nameTouched, setNameTouched] = createSignal(false);
  const [url, setUrl] = createSignal("");
  const [secret, setSecret] = createSignal("");
  const [clientId, setClientId] = createSignal("");
  const [problem, setProblem] = createSignal<TranslationKey>();
  const [connector, setConnector] = createSignal<Connector>();
  /** `updatedAt` do conector quando a autorização começou: um erro mais novo que isso é desta tentativa. */
  const [startedAt, setStartedAt] = createSignal<string>();

  const live = createMemo(() => {
    const created = connector();
    return created === undefined ? undefined : (props.current(created.id) ?? created);
  });
  const normalizedUrl = createMemo(() => normalizeConnectorUrl(url()));
  const canSubmit = createMemo(() => normalizedUrl() !== undefined && validConnectorName(name()));
  const visiblePresets = createMemo(() => {
    const term = filter().trim().toLowerCase();
    return presets().filter(
      (preset) =>
        term === "" || preset.name.toLowerCase().includes(term) || preset.description.toLowerCase().includes(term),
    );
  });

  const reset = () => {
    setTab("catalog");
    setStep("choose");
    setFilter("");
    setPresetId(undefined);
    setName("");
    setNameTouched(false);
    setUrl("");
    setSecret("");
    setClientId("");
    setProblem(undefined);
    setConnector(undefined);
    setStartedAt(undefined);
  };

  // Ao abrir: limpa, lê o catálogo e, em "Reautorizar", já pede a URL de autorização.
  createEffect(
    () => props.open,
    (open) => {
      if (!open) return;
      reset();
      props.api.presets().then(
        (items) => setPresets(items),
        () => setPresets([]),
      );
      const resume = props.resume;
      if (resume !== undefined) {
        setConnector(resume);
        setName(resume.name);
        void authorize(resume);
      }
    },
  );

  // Esperando o navegador: o evento `connector.changed` atualiza a lista, e a folha fecha quando o conector fica ok.
  createEffect(
    () => [step(), live()] as const,
    ([current, value]) => {
      if (value === undefined) return;
      if ((current === "waiting" || current === "saving") && value.state === "ok") {
        finish(value, "connectors.added.authorized");
        return;
      }
      if (current !== "waiting") return;
      const code = connectorErrorCode(value.errorCode);
      if (code !== undefined && value.updatedAt !== startedAt()) {
        if (code === "manual_client_required") setStep("manualClient");
        else setProblem(`connectors.errorCode.${code}` as TranslationKey);
      }
    },
  );

  /** Uma vez só: o passo `done` desliga a espera antes de avisar a tela. */
  const finish = (value: Connector, message: TranslationKey) => {
    if (step() === "done") return;
    setStep("done");
    props.onDone(value, message);
  };

  const pickPreset = (preset: ConnectorPreset) => {
    setPresetId(preset.id);
    setUrl(preset.url);
    setName(preset.name.slice(0, 60));
    setNameTouched(true);
    setProblem(undefined);
  };

  const failureKey = (cause: unknown): TranslationKey => {
    const failure = connectorFailure(cause);
    switch (failure.kind) {
      case "conflict":
        return "connectors.add.errors.conflict";
      case "invalid":
        return "connectors.add.errors.invalid";
      case "unavailable":
        return "connectors.add.errors.unavailable";
      case "offline":
        return "connectors.errors.offline";
      default:
        return "connectors.add.errors.failed";
    }
  };

  async function authorize(target: Connector) {
    setProblem(undefined);
    setStep("waiting");
    setStartedAt((props.current(target.id) ?? target).updatedAt);
    try {
      const result = await props.api.authorize(target.id);
      const safe = safeAuthorizeUrl(result.authorizeUrl);
      if (safe === undefined) {
        setProblem("connectors.add.errors.failed");
        return;
      }
      props.openUrl(safe);
    } catch (cause) {
      if (connectorFailure(cause).kind === "conflict") {
        // 409: sem CIMD nem DCR (cliente do dono) ou conector desligado. O conector diz qual.
        try {
          const fresh = await props.api.get(target.id);
          setConnector(fresh);
          if (fresh.errorCode === "manual_client_required") {
            setStep("manualClient");
            return;
          }
        } catch {
          // Sem o conector, fica o aviso genérico.
        }
        setProblem("connectors.add.errors.authorizeConflict");
        return;
      }
      setProblem(failureKey(cause));
    }
  }

  async function submit() {
    const target = normalizedUrl();
    if (target === undefined || !validConnectorName(name()) || step() !== "choose") return;
    setStep("creating");
    setProblem(undefined);
    try {
      const created = await props.api.create(props.projectId, { name: name(), url: target });
      setConnector(created.connector);
      if (created.next === "ready") {
        finish(created.connector, "connectors.added.ready");
        return;
      }
      if (created.next === "api_key") {
        setStep("apiKey");
        return;
      }
      await authorize(created.connector);
    } catch (cause) {
      setStep("choose");
      setProblem(failureKey(cause));
    }
  }

  async function saveSecret() {
    const target = live();
    if (target === undefined) return;
    const manual = step() === "manualClient";
    const value = manual
      ? JSON.stringify({
          client_id: clientId().trim(),
          ...(secret() === "" ? {} : { client_secret: secret() }),
        })
      : secret();
    if ((manual && clientId().trim() === "") || (!manual && secret() === "")) return;
    const back = step();
    setStep("saving");
    setProblem(undefined);
    try {
      const updated = await props.api.attachSecret(
        target,
        i18n.t(manual ? "connectors.add.clientSecretName" : "connectors.add.keySecretName", { name: target.name }),
        value,
      );
      setSecret("");
      setConnector(updated);
      if (manual) await authorize(updated);
      else finish(updated, "connectors.added.ready");
    } catch (cause) {
      setStep(back);
      setProblem(connectorFailure(cause).kind === "invalid" ? "connectors.add.errors.secret" : failureKey(cause));
    }
  }

  const title = () =>
    props.resume === undefined
      ? i18n.t("connectors.add.title")
      : i18n.t("connectors.add.reauthorizeTitle", { name: props.resume.name });

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      dismissible={step() !== "creating" && step() !== "saving"}
      class="cn-add"
      title={title()}
      actions={
        <>
          <span class="cap cn-scope-note">{i18n.t("connectors.add.scope", { project: props.projectName })}</span>
          <Button variant="ghost" onClick={() => props.onClose()}>
            {i18n.t("connectors.cancel")}
          </Button>
          <Switch>
            <Match when={step() === "choose" || step() === "creating"}>
              <Button
                variant="primary"
                disabled={!canSubmit()}
                loading={step() === "creating"}
                onClick={() => void submit()}
              >
                <Show when={validConnectorName(name())} fallback={i18n.t("connectors.add.connect")}>
                  {i18n.t("connectors.add.connectNamed", { name: name().trim() })}
                </Show>
              </Button>
            </Match>
            <Match when={step() === "apiKey" || step() === "manualClient" || step() === "saving"}>
              <Button
                variant="primary"
                loading={step() === "saving"}
                disabled={step() === "manualClient" ? clientId().trim() === "" : step() === "apiKey" && secret() === ""}
                onClick={() => void saveSecret()}
              >
                {i18n.t("connectors.add.saveSecret")}
              </Button>
            </Match>
          </Switch>
        </>
      }
    >
      <div class="cn-add-body">
        <Show when={problem()}>
          {(key) => (
            <div class="notice danger cn-notice" role="alert">
              <Icon name="alert-circle" />
              <span class="notice-text">{i18n.t(key())}</span>
            </div>
          )}
        </Show>
        <Switch>
          <Match when={step() === "waiting"}>
            <div class="empty cn-wait" role="status">
              <div class="empty-ico">
                <Spinner label={i18n.t("connectors.add.waitingTitle", { name: live()?.name ?? name() })} />
              </div>
              <h3 class="empty-title">{i18n.t("connectors.add.waitingTitle", { name: live()?.name ?? name() })}</h3>
              <p class="empty-text">{i18n.t("connectors.add.waitingText")}</p>
              <div class="actions">
                <Button
                  variant="ghost"
                  icon="external-link"
                  onClick={() => {
                    const target = live();
                    if (target !== undefined) void authorize(target);
                  }}
                >
                  {i18n.t("connectors.add.openAgain")}
                </Button>
              </div>
            </div>
          </Match>
          <Match when={step() === "apiKey" || (step() === "saving" && live()?.authKind === "api_key")}>
            <p>{i18n.t("connectors.add.apiKeyText", { name: live()?.name ?? name() })}</p>
            <Input
              type="password"
              autocomplete="off"
              label={i18n.t("connectors.add.apiKeyLabel")}
              help={i18n.t("connectors.add.vaultHelp")}
              value={secret()}
              onInput={(event) => setSecret(event.currentTarget.value)}
            />
          </Match>
          <Match when={step() === "manualClient" || step() === "saving"}>
            <p>{i18n.t("connectors.add.manualText", { name: live()?.name ?? name() })}</p>
            <Input
              mono
              autocomplete="off"
              label={i18n.t("connectors.add.clientIdLabel")}
              value={clientId()}
              maxlength={512}
              onInput={(event) => setClientId(event.currentTarget.value)}
            />
            <Input
              type="password"
              autocomplete="off"
              optional={i18n.t("connectors.add.optional")}
              label={i18n.t("connectors.add.clientSecretLabel")}
              help={i18n.t("connectors.add.vaultHelp")}
              value={secret()}
              onInput={(event) => setSecret(event.currentTarget.value)}
            />
          </Match>
          <Match when={true}>
            <Tabs
              aria-label={i18n.t("connectors.add.tabsLabel")}
              value={tab()}
              onChange={(value) => setTab(value as Tab)}
              items={[
                { value: "catalog", label: i18n.t("connectors.add.tab.catalog") },
                { value: "url", label: i18n.t("connectors.add.tab.url") },
                { value: "command", label: i18n.t("connectors.add.tab.command"), disabled: true },
              ]}
            >
              <TabPanel value="catalog" class="cn-tab">
                <Input
                  type="search"
                  label={i18n.t("connectors.add.catalogSearch")}
                  value={filter()}
                  maxlength={60}
                  onInput={(event) => setFilter(event.currentTarget.value)}
                />
                <Show
                  when={visiblePresets().length > 0}
                  fallback={<p class="cap">{i18n.t("connectors.add.catalogEmpty")}</p>}
                >
                  <ul class="cn-presets" aria-label={i18n.t("connectors.add.catalogLabel")}>
                    <For each={visiblePresets()}>
                      {(preset) => (
                        <li>
                          <button
                            type="button"
                            class={["cn-preset", { selected: presetId() === preset.id }]}
                            aria-pressed={presetId() === preset.id ? "true" : "false"}
                            data-preset={preset.id}
                            onClick={() => pickPreset(preset)}
                          >
                            <Icon name="puzzle" />
                            <span class="cn-preset-text">
                              <span class="cn-preset-name">{preset.name}</span>
                              <span class="cap">{preset.description}</span>
                            </span>
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </TabPanel>
              <TabPanel value="url" class="cn-tab">
                <Input
                  type="url"
                  mono
                  label={i18n.t("connectors.add.urlLabel")}
                  placeholder="https://"
                  maxlength={2048}
                  value={url()}
                  error={
                    url().trim() !== "" && normalizedUrl() === undefined
                      ? i18n.t("connectors.add.urlInvalid")
                      : undefined
                  }
                  help={i18n.t("connectors.add.urlHelp")}
                  onInput={(event) => {
                    const value = event.currentTarget.value;
                    setUrl(value);
                    setPresetId(undefined);
                    if (!nameTouched()) setName(suggestConnectorName(value));
                  }}
                />
                <Input
                  label={i18n.t("connectors.add.nameLabel")}
                  maxlength={60}
                  value={name()}
                  onInput={(event) => {
                    setName(event.currentTarget.value);
                    setNameTouched(true);
                  }}
                />
              </TabPanel>
              <TabPanel value="command" class="cn-tab">
                <p class="cap">{i18n.t("connectors.add.commandOnlyAde")}</p>
              </TabPanel>
            </Tabs>
            <p class="cap" id={`cn-cmd-${ids}`}>
              <Icon name="terminal-2" /> {i18n.t("connectors.add.commandOnlyAde")}
            </p>
            <p class="cap">{i18n.t("connectors.add.vaultNote")}</p>
          </Match>
        </Switch>
      </div>
    </Dialog>
  );
}
