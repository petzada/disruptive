/**
 * Cartão da conta do WhatsApp enquanto ela não está conectada (spec M4-03 [4.3.4]): colar a chave do WhatsMiau,
 * ler o QR (ou digitar o código de pareamento), esperar a conexão e recomeçar quando o celular saiu ou deu erro.
 *
 * - O QR e o código chegam só pelo evento ao vivo e ficam em memória por 60 s, com a contagem à vista. Expirado,
 *   a imagem sai da tela e fica o aviso; um QR novo que chegue (o servidor renova por alguns minutos) volta a valer.
 * - O QR é uma imagem `data:` PNG conferida antes (nunca URL remota) e nunca vai para log, armazenamento ou URL.
 * - A chave vai direto para o cofre (finalidade `connector`) e o campo se esvazia ao enviar.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, Input, Spinner, TabPanel, Tabs } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, Match, Show, Switch } from "solid-js";

import { type AccountView, normalizePhone } from "../../lib/bots/whatsapp.ts";

export type PairingBusy = "connect" | "code" | "restart";

export interface PairingCardProps {
  readonly view: AccountView;
  /** Imagem do QR já conferida (`data:image/png;base64,…`). */
  readonly qr: string | undefined;
  /** Código de pareamento já formatado (`ABCD-1234`). */
  readonly code: string | undefined;
  readonly expired: boolean;
  readonly secondsLeft: number | undefined;
  readonly busy: PairingBusy | undefined;
  readonly error: TranslationKey | undefined;
  readonly onConnect: (apiKey: string) => void;
  readonly onPairingCode: (phone: string) => void;
  readonly onRestart: () => void;
}

export function PairingCard(props: PairingCardProps): JSX.Element {
  const i18n = useI18n();
  const ids = createUniqueId();
  const titleId = `wa-pair-title-${ids}`;
  const [apiKey, setApiKey] = createSignal("");
  const [phone, setPhone] = createSignal("");
  const [phoneTouched, setPhoneTouched] = createSignal(false);
  const [tab, setTab] = createSignal("qr");
  const phoneError = () =>
    phoneTouched() && phone().trim() !== "" && normalizePhone(phone()) === undefined
      ? i18n.t("whatsapp.pair.phoneInvalid")
      : undefined;

  const submitKey = (event: SubmitEvent) => {
    event.preventDefault();
    const value = apiKey().trim();
    if (value === "" || props.busy !== undefined) return;
    setApiKey("");
    props.onConnect(value);
  };
  const submitPhone = (event: SubmitEvent) => {
    event.preventDefault();
    setPhoneTouched(true);
    const value = normalizePhone(phone());
    if (value === undefined || props.busy !== undefined) return;
    props.onPairingCode(value);
  };

  const countdown = () => (
    <Show when={props.secondsLeft}>
      {(seconds) => <p class="cap wa-countdown">{i18n.t("whatsapp.pair.validFor", { count: seconds() })}</p>}
    </Show>
  );
  const expiredNotice = () => (
    <div class="notice warn wa-notice" role="status">
      <Icon name="clock-x" />
      <span class="notice-text">{i18n.t("whatsapp.pair.expired")}</span>
    </div>
  );

  return (
    <section class="wa-pair" aria-labelledby={titleId} data-view={props.view}>
      <div class="wa-pair-head">
        <span class="wa-pair-ico" aria-hidden="true">
          <Icon name="brand-whatsapp" />
        </span>
        <div class="wa-pair-text">
          <h2 id={titleId} class="wa-pair-title">
            {i18n.t(`whatsapp.pair.title.${props.view}` as TranslationKey)}
          </h2>
          <p class="cap wa-pair-sub">{i18n.t(`whatsapp.pair.text.${props.view}` as TranslationKey)}</p>
        </div>
      </div>

      <Show when={props.error}>
        {(key) => (
          <div class="notice danger wa-notice" role="alert">
            <Icon name="alert-circle" />
            <span class="notice-text">{i18n.t(key())}</span>
          </div>
        )}
      </Show>

      <Switch>
        <Match when={props.view === "none"}>
          <form class="wa-pair-form" onSubmit={submitKey}>
            <Input
              type="password"
              autocomplete="off"
              spellcheck={false}
              label={i18n.t("whatsapp.pair.keyLabel")}
              help={i18n.t("whatsapp.pair.keyHelp")}
              value={apiKey()}
              onInput={(event) => setApiKey(event.currentTarget.value)}
            />
            <div class="wa-pair-acts">
              <Button
                type="submit"
                variant="primary"
                icon="lock"
                disabled={apiKey().trim() === "" || props.busy !== undefined}
              >
                {props.busy === "connect" ? i18n.t("whatsapp.pair.connecting") : i18n.t("whatsapp.pair.connect")}
              </Button>
            </div>
          </form>
        </Match>

        <Match when={props.view === "pending_qr"}>
          <Tabs
            aria-label={i18n.t("whatsapp.pair.methods")}
            value={tab()}
            onChange={setTab}
            items={[
              { value: "qr", label: i18n.t("whatsapp.pair.qrTab"), icon: "qrcode" },
              { value: "code", label: i18n.t("whatsapp.pair.codeTab"), icon: "device-mobile" },
            ]}
          >
            <TabPanel value="qr" class="wa-pair-panel">
              <Switch>
                <Match when={props.expired}>{expiredNotice()}</Match>
                <Match when={props.qr}>
                  {(src) => (
                    <div class="wa-qr-wrap">
                      <img class="wa-qr" src={src()} alt={i18n.t("whatsapp.pair.qrAlt")} />
                      <div class="wa-qr-text">
                        <ol class="wa-steps">
                          <li>{i18n.t("whatsapp.pair.step1")}</li>
                          <li>{i18n.t("whatsapp.pair.step2")}</li>
                          <li>{i18n.t("whatsapp.pair.step3")}</li>
                        </ol>
                        {countdown()}
                      </div>
                    </div>
                  )}
                </Match>
                <Match when={true}>
                  <div class="wa-wait" role="status">
                    <Spinner />
                    <span class="cap">{i18n.t("whatsapp.pair.waitingQr")}</span>
                  </div>
                </Match>
              </Switch>
            </TabPanel>
            <TabPanel value="code" class="wa-pair-panel">
              <form class="wa-pair-form" onSubmit={submitPhone}>
                <Input
                  type="tel"
                  inputmode="tel"
                  autocomplete="off"
                  label={i18n.t("whatsapp.pair.phoneLabel")}
                  help={i18n.t("whatsapp.pair.phoneHelp")}
                  error={phoneError()}
                  value={phone()}
                  onInput={(event) => setPhone(event.currentTarget.value)}
                  onBlur={() => setPhoneTouched(true)}
                />
                <div class="wa-pair-acts">
                  <Button
                    type="submit"
                    variant="secondary"
                    disabled={normalizePhone(phone()) === undefined || props.busy !== undefined}
                  >
                    {i18n.t("whatsapp.pair.askCode")}
                  </Button>
                </div>
              </form>
              <Switch>
                <Match when={props.expired && props.code === undefined && tab() === "code"}>{expiredNotice()}</Match>
                <Match when={props.code}>
                  {(code) => (
                    <div class="wa-code-wrap">
                      <span class="cap">{i18n.t("whatsapp.pair.codeLabel")}</span>
                      <output class="wa-code">{code()}</output>
                      <p class="cap">{i18n.t("whatsapp.pair.codeHow")}</p>
                      {countdown()}
                    </div>
                  )}
                </Match>
              </Switch>
            </TabPanel>
          </Tabs>
          <div class="wa-pair-acts">
            <Button variant="ghost" icon="refresh" disabled={props.busy !== undefined} onClick={props.onRestart}>
              {i18n.t("whatsapp.pair.restart")}
            </Button>
          </div>
        </Match>

        <Match when={props.view === "connecting"}>
          <div class="wa-wait" role="status">
            <Spinner />
            <span class="cap">{i18n.t("whatsapp.pair.connectingPhone")}</span>
          </div>
        </Match>

        <Match when={props.view === "logged_out" || props.view === "error"}>
          <div class="wa-pair-acts">
            <Button variant="primary" icon="refresh" disabled={props.busy !== undefined} onClick={props.onRestart}>
              {i18n.t("whatsapp.pair.again")}
            </Button>
          </div>
        </Match>
      </Switch>
    </section>
  );
}
