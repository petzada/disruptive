/**
 * Ajustes › Dispositivos (#160, spec M2-02, screen 19): the connection screen with the bots VPS and the
 * list of paired devices. The address and the code go to the native side only after the person confirms
 * the exact HTTPS origin; the device token never comes to this page. A revoked pairing lands back here.
 */
import { type I18n, type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Dialog, Icon, Input, Textarea } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Match, onSettled, Show, Switch } from "solid-js";

import type { DeviceSummary } from "../../../../packages/contracts/src/bots/devices.ts";
import {
  DEVICE_LABEL_MAX_LENGTH,
  formatCode,
  normalizeCode,
  normalizeDeviceLabel,
  normalizeOrigin,
  parsePairingText,
} from "../lib/bots/input.ts";
import type { BotsErrorCode } from "../lib/bots/native.ts";
import { type BotsController, type CommandFailure, useBots } from "../lib/bots/store.ts";
import { SetSection } from "./parts.tsx";

/** Message of a failure of a `bots_*` command, in the person's language. */
export function botsErrorText(t: I18n["t"], failure: CommandFailure): string {
  if (failure.code === "rate_limited" && failure.retryAfterMs !== undefined) {
    return t("bots.errors.rateLimitedIn", { seconds: Math.max(1, Math.ceil(failure.retryAfterMs / 1000)) });
  }
  return t(`bots.errors.${failure.code}` as TranslationKey);
}

export function DevicesSection(): JSX.Element {
  const i18n = useI18n();
  const bots = useBots();
  return (
    <>
      <h1 class="set-title">{i18n.t("settings.devices.title")}</h1>
      <p class="muted set-lead">{i18n.t("settings.devices.intro")}</p>
      <Show
        when={bots !== undefined && bots.state.status !== "unavailable" ? bots : undefined}
        fallback={
          <div class="notice set-notice">
            <Icon name="plug-x" />
            <span class="notice-text">{i18n.t("settings.devices.desktopOnly")}</span>
          </div>
        }
      >
        {(controller) => (
          <Switch>
            <Match when={controller().state.status === "loading"}>
              <p class="muted set-loading">{i18n.t("ui.loading")}</p>
            </Match>
            <Match when={controller().state.status === "failed"}>
              <div class="notice danger set-notice" role="alert">
                <Icon name="alert-circle" />
                <span class="notice-text">{i18n.t("settings.devices.statusFailed")}</span>
                <Button size="sm" variant="ghost" onClick={() => void controller().start()}>
                  {i18n.t("settings.retry")}
                </Button>
              </div>
            </Match>
            <Match when={controller().state.status === "unpaired"}>
              <ConnectForm controller={controller()} />
            </Match>
            <Match when={controller().state.status === "paired"}>
              <PairedView controller={controller()} />
            </Match>
          </Switch>
        )}
      </Show>
    </>
  );
}

type FieldErrors = Partial<Record<"origin" | "code" | "label" | "qr", string>>;

/** Address, code (or the QR content) and this computer's name; then the explicit origin confirmation. */
export function ConnectForm(props: { readonly controller: BotsController }): JSX.Element {
  const i18n = useI18n();
  const ids = createUniqueId();
  const [origin, setOrigin] = createSignal("");
  const [code, setCode] = createSignal("");
  const [label, setLabel] = createSignal(i18n.t("settings.devices.connect.defaultLabel"));
  const [qr, setQr] = createSignal("");
  const [errors, setErrors] = createSignal<FieldErrors>({});
  const [failure, setFailure] = createSignal<string | undefined>(undefined);
  const [confirming, setConfirming] = createSignal<{ origin: string; code: string; label: string } | undefined>(
    undefined,
  );
  const [busy, setBusy] = createSignal(false);

  const readQr = (text: string) => {
    setQr(text);
    if (text.trim() === "") {
      setErrors(({ qr: _cleared, ...rest }) => rest);
      return;
    }
    const target = parsePairingText(text);
    if (target === null) {
      setErrors((current) => ({ ...current, qr: i18n.t("settings.devices.connect.qrInvalid") }));
      return;
    }
    // The QR fills the fields; its origin is still confirmed before anything is sent.
    setOrigin(target.origin);
    setCode(formatCode(target.code));
    setQr("");
    setErrors({});
  };

  const review = (event: SubmitEvent) => {
    event.preventDefault();
    setFailure(undefined);
    const normalizedOrigin = normalizeOrigin(origin());
    const normalizedCode = normalizeCode(code());
    const normalizedLabel = normalizeDeviceLabel(label());
    const next: FieldErrors = {};
    if (normalizedOrigin === null) next.origin = i18n.t("bots.errors.invalid_origin");
    if (normalizedCode === null) next.code = i18n.t("bots.errors.invalid_code");
    if (normalizedLabel === null) next.label = i18n.t("bots.errors.invalid_label");
    setErrors(next);
    if (normalizedOrigin === null || normalizedCode === null || normalizedLabel === null) return;
    setOrigin(normalizedOrigin);
    setConfirming({ origin: normalizedOrigin, code: normalizedCode, label: normalizedLabel });
  };

  const send = async () => {
    const target = confirming();
    if (target === undefined) return;
    setBusy(true);
    const result = await props.controller.pair(target);
    setBusy(false);
    setConfirming(undefined);
    if (result === undefined) return;
    // The code is single use: a refused one is cleared so a new one is asked for.
    if (result.code === "unauthenticated" || result.code === "expired") setCode("");
    if (result.code === "invalid_origin") setErrors({ origin: botsErrorText(i18n.t, result) });
    else if (result.code === "invalid_code") setErrors({ code: botsErrorText(i18n.t, result) });
    else if (result.code === "invalid_label") setErrors({ label: botsErrorText(i18n.t, result) });
    else setFailure(botsErrorText(i18n.t, result));
  };

  return (
    <>
      <Show when={props.controller.state.revoked}>
        <div class="notice warn set-notice" role="status">
          <Icon name="alert-triangle" />
          <span class="notice-text">{i18n.t("settings.devices.connect.revoked")}</span>
        </div>
      </Show>
      <Show when={props.controller.state.remoteUnconfirmed}>
        <div class="notice warn set-notice" role="status">
          <Icon name="alert-triangle" />
          <span class="notice-text">{i18n.t("settings.devices.unpair.notConfirmed")}</span>
        </div>
      </Show>
      <Show
        when={confirming()}
        fallback={
          <SetSection title={i18n.t("settings.devices.connect.title")}>
            <p class="cap dev-help">{i18n.t("settings.devices.connect.help")}</p>
            <form class="dev-form" onSubmit={review} novalidate>
              <Input
                id={`dev-origin-${ids}`}
                label={i18n.t("settings.devices.connect.origin")}
                help={i18n.t("settings.devices.connect.originHelp")}
                mono
                inputmode="url"
                autocomplete="off"
                spellcheck={false}
                placeholder="https://"
                maxlength={512}
                value={origin()}
                error={errors().origin}
                onInput={(event) => setOrigin(event.currentTarget.value)}
              />
              <Input
                id={`dev-code-${ids}`}
                label={i18n.t("settings.devices.connect.code")}
                help={i18n.t("settings.devices.connect.codeHelp")}
                mono
                inputmode="numeric"
                autocomplete="one-time-code"
                spellcheck={false}
                placeholder="0000 0000"
                maxlength={12}
                value={code()}
                error={errors().code}
                onInput={(event) => setCode(event.currentTarget.value)}
              />
              <Input
                id={`dev-label-${ids}`}
                label={i18n.t("settings.devices.connect.label")}
                help={i18n.t("settings.devices.connect.labelHelp")}
                maxlength={DEVICE_LABEL_MAX_LENGTH}
                value={label()}
                error={errors().label}
                onInput={(event) => setLabel(event.currentTarget.value)}
              />
              <Textarea
                id={`dev-qr-${ids}`}
                label={i18n.t("settings.devices.connect.qr")}
                optional={i18n.t("settings.devices.connect.optional")}
                help={i18n.t("settings.devices.connect.qrHelp")}
                mono
                rows={2}
                spellcheck={false}
                maxlength={512}
                value={qr()}
                error={errors().qr}
                onInput={(event) => readQr(event.currentTarget.value)}
              />
              <Show when={failure()}>
                {(message) => (
                  <div class="notice danger" role="alert">
                    <Icon name="alert-circle" />
                    <span class="notice-text">{message()}</span>
                  </div>
                )}
              </Show>
              <div class="dev-actions">
                <Button type="submit" variant="primary">
                  {i18n.t("settings.devices.connect.review")}
                </Button>
              </div>
            </form>
          </SetSection>
        }
      >
        {(target) => (
          <SetSection title={i18n.t("settings.devices.confirm.title")}>
            <div class="acard dev-confirm">
              <p class="cap">{i18n.t("settings.devices.confirm.body")}</p>
              <p class="dev-origin mono" data-testid="confirm-origin">
                {target().origin}
              </p>
              <div class="notice warn">
                <Icon name="alert-triangle" />
                <span class="notice-text">{i18n.t("settings.devices.confirm.warning")}</span>
              </div>
              <div class="dev-actions">
                <Button variant="ghost" disabled={busy()} onClick={() => setConfirming(undefined)}>
                  {i18n.t("settings.devices.confirm.back")}
                </Button>
                <Button variant="primary" loading={busy()} onClick={() => void send()}>
                  {i18n.t("settings.devices.confirm.send")}
                </Button>
              </div>
            </div>
          </SetSection>
        )}
      </Show>
    </>
  );
}

function linkTone(state: string): "ok" | "warn" | "busy" {
  if (state === "online") return "ok";
  if (state === "offline") return "warn";
  return "busy";
}

/** This computer's link with the VPS, and the paired devices with "Tirar acesso". */
function PairedView(props: { readonly controller: BotsController }): JSX.Element {
  const i18n = useI18n();
  const state = () => props.controller.state;
  const [notice, setNotice] = createSignal<{ tone: "success" | "warn" | "danger"; text: string } | undefined>(
    undefined,
  );
  const [target, setTarget] = createSignal<DeviceSummary | "self" | undefined>(undefined);
  const [busy, setBusy] = createSignal(false);

  onSettled(() => {
    if (props.controller.state.devicesStatus === "idle") void props.controller.loadDevices();
  });

  const linkText = createMemo(() => {
    const link = state().link;
    if (link.state === "offline" && link.retryInMs !== undefined) {
      return i18n.t("bots.link.offlineIn", { seconds: Math.max(1, Math.ceil(link.retryInMs / 1000)) });
    }
    return i18n.t(`bots.link.${link.state}` as TranslationKey);
  });
  const lastSeen = (device: DeviceSummary) => {
    if (device.lastSeenAt === undefined) return i18n.t("settings.devices.list.never");
    const time = Date.parse(device.lastSeenAt);
    return Number.isNaN(time) ? i18n.t("settings.devices.list.never") : i18n.format.relativeTime(time);
  };
  const isSelf = (device: DeviceSummary) => device.id === state().deviceId;
  const targetLabel = () => {
    const current = target();
    return current === "self" || current === undefined ? i18n.t("settings.devices.list.thisComputer") : current.label;
  };

  const confirm = async () => {
    const current = target();
    if (current === undefined) return;
    setBusy(true);
    setNotice(undefined);
    if (current === "self") {
      const result = await props.controller.unpair();
      setBusy(false);
      setTarget(undefined);
      // On success the section goes back to the connection form, which tells when the VPS did not confirm.
      if ("code" in result) setNotice({ tone: "danger", text: botsErrorText(i18n.t, result) });
      return;
    }
    const result = await props.controller.revoke(current.id);
    setBusy(false);
    setTarget(undefined);
    if (result === undefined) {
      setNotice({ tone: "success", text: i18n.t("settings.devices.list.revoked", { label: current.label }) });
    } else {
      setNotice({ tone: "danger", text: botsErrorText(i18n.t, result) });
    }
  };

  return (
    <>
      <div class="acards">
        <section class="acard" aria-label={i18n.t("settings.devices.vps.label")}>
          <div class="acard-head">
            <span class="logo" aria-hidden="true">
              <Icon name="server" />
            </span>
            <div class="meta">
              <b>{i18n.t("settings.devices.vps.title")}</b>
              <span class="cap mono">{state().origin}</span>
            </div>
            <span class={["st", linkTone(state().link.state)]} role="status">
              <Icon name={state().link.state === "online" ? "circle-check" : "circle-dashed"} />
              {linkText()}
            </span>
            <Button size="sm" variant="ghost" destructive onClick={() => setTarget("self")}>
              {i18n.t("settings.devices.unpair.action")}
            </Button>
          </div>
          <Show when={state().link.state === "offline"}>
            <div class="notice warn dev-offline">
              <Icon name="alert-triangle" />
              <span class="notice-text">{i18n.t("settings.devices.vps.offline")}</span>
            </div>
          </Show>
        </section>
      </div>

      <Show when={notice()}>
        {(current) => (
          <div class={["notice", current().tone, "set-notice"]} role={current().tone === "danger" ? "alert" : "status"}>
            <Icon name={current().tone === "success" ? "circle-check" : "alert-circle"} />
            <span class="notice-text">{current().text}</span>
          </div>
        )}
      </Show>

      <div class="vault-bar">
        <b>{i18n.t("settings.devices.list.title")}</b>
        <span class="cap">{String(state().devices.length)}</span>
        <span class="banner-spacer" />
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          loading={state().devicesStatus === "loading"}
          onClick={() => void props.controller.loadDevices()}
        >
          {i18n.t("settings.devices.list.refresh")}
        </Button>
      </div>
      <p class="cap dev-help">{i18n.t("settings.devices.list.help")}</p>

      <Show when={state().devicesStatus === "failed"}>
        <div class="notice danger set-notice" role="alert">
          <Icon name="alert-circle" />
          <span class="notice-text">
            {botsErrorText(i18n.t, { code: state().devicesError ?? ("protocol" satisfies BotsErrorCode) })}
          </span>
          <Button size="sm" variant="ghost" onClick={() => void props.controller.loadDevices()}>
            {i18n.t("settings.retry")}
          </Button>
        </div>
      </Show>

      <Show
        when={state().devices.length > 0}
        fallback={
          <Show when={state().devicesStatus === "ready"}>
            <p class="cap set-empty">{i18n.t("settings.devices.list.empty")}</p>
          </Show>
        }
      >
        <table class="ktable dev-table">
          <caption class="visually-hidden">{i18n.t("settings.devices.list.title")}</caption>
          <thead>
            <tr>
              <th scope="col" class="dev-th">
                {i18n.t("settings.devices.list.device")}
              </th>
              <th scope="col" class="dev-th dev-seen">
                {i18n.t("settings.devices.list.seen")}
              </th>
              <th scope="col" class="dev-th dev-act">
                <span class="visually-hidden">{i18n.t("settings.devices.list.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            <For each={state().devices}>
              {(device) => (
                <tr>
                  <td>
                    <span class="dev-name">
                      <span class="logo-sm" aria-hidden="true">
                        <Icon name={device.kind === "desktop" ? "device-desktop" : "device-mobile"} />
                      </span>
                      <span class="dev-meta">
                        <span class="ellipsis dev-label">{device.label}</span>
                        <span class="cap ellipsis">
                          {i18n.t(`settings.devices.kind.${device.kind}` as TranslationKey)}
                          <Show when={isSelf(device)}> · {i18n.t("settings.devices.list.thisComputer")}</Show>
                        </span>
                      </span>
                    </span>
                  </td>
                  <td class="used">{lastSeen(device)}</td>
                  <td class="dev-act">
                    <Show when={!isSelf(device)}>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={i18n.t("settings.devices.list.revokeNamed", { label: device.label })}
                        onClick={() => setTarget(device)}
                      >
                        {i18n.t("settings.devices.list.revoke")}
                      </Button>
                    </Show>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </Show>
      <Show when={state().nextCursor !== null}>
        <div class="set-foot">
          <Button
            size="sm"
            variant="secondary"
            loading={state().devicesStatus === "loading"}
            onClick={() => void props.controller.loadDevices(true)}
          >
            {i18n.t("settings.devices.list.more")}
          </Button>
        </div>
      </Show>

      <Dialog
        open={target() !== undefined}
        onOpenChange={(open) => {
          if (!open && !busy()) setTarget(undefined);
        }}
        title={
          target() === "self"
            ? i18n.t("settings.devices.unpair.title")
            : i18n.t("settings.devices.list.confirmTitle", { label: targetLabel() })
        }
        description={
          target() === "self" ? i18n.t("settings.devices.unpair.body") : i18n.t("settings.devices.list.confirmBody")
        }
        actions={
          <>
            <Button variant="ghost" disabled={busy()} onClick={() => setTarget(undefined)}>
              {i18n.t("settings.cancel")}
            </Button>
            <Button variant="primary" destructive loading={busy()} onClick={() => void confirm()}>
              {target() === "self" ? i18n.t("settings.devices.unpair.action") : i18n.t("settings.devices.list.revoke")}
            </Button>
          </>
        }
      />
    </>
  );
}
