/**
 * Detalhe de um conector MCP (tela 16, estado `ferramentas`): painel lateral não modal com a conexão, as ferramentas
 * e a decisão de cada uma (Permitir, Perguntar, Bloquear), e as ações do conector (Reautorizar, Sincronizar,
 * Desligar/Ligar e Remover com confirmação em dois passos).
 *
 * Nome, descrição e dicas de cada ferramenta vêm do servidor MCP: conteúdo externo, sempre como texto. Uma
 * ferramenta que mudou depois de permitida volta a "Perguntar" no servidor, e aqui ganha um aviso amarelo.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Badge, Button, Icon, type IconName } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from "solid-js";

import {
  type Connector,
  type ConnectorApi,
  type ConnectorTool,
  type ConnectorToolDecision,
  canSync,
  connectorErrorCode,
  connectorFailure,
  needsAuthorization,
  toolHints,
} from "../../lib/bots/connectors.ts";
import { ConnectorStateLabel } from "./ConnectorState.tsx";

export interface ConnectorDetailProps {
  readonly id: string;
  readonly titleId: string;
  readonly connector: Connector;
  readonly api: ConnectorApi;
  /** Sobe a cada `connector-tools.changed` deste conector: a lista de ferramentas é lida de novo. */
  readonly toolsTick: number;
  /** Nomes dos bots com `mcp:<slug>` neste projeto. */
  readonly usedBy: readonly string[];
  readonly onClose: () => void;
  readonly onChanged: (connector: Connector) => void;
  readonly onRemoved: (connector: Connector) => void;
  readonly onAuthorize: (connector: Connector) => void;
}

const DECISIONS: readonly ConnectorToolDecision[] = ["allow", "ask", "deny"];
const DECISION_ICON: Readonly<Record<ConnectorToolDecision, IconName>> = {
  allow: "check",
  ask: "hand-stop",
  deny: "ban",
};

export function ConnectorDetail(props: ConnectorDetailProps): JSX.Element {
  const i18n = useI18n();
  const ids = createUniqueId();
  const [tools, setTools] = createSignal<ConnectorTool[]>([]);
  const [toolsStatus, setToolsStatus] = createSignal<"loading" | "ready" | "failed">("loading");
  const [busy, setBusy] = createSignal<string>();
  const [confirmRemove, setConfirmRemove] = createSignal(false);
  const [notice, setNotice] = createSignal<{ readonly key: TranslationKey; readonly danger?: boolean }>();
  let request = 0;

  async function loadTools(connectorId: string) {
    const mine = ++request;
    setToolsStatus("loading");
    try {
      const list = await props.api.tools(connectorId);
      if (mine !== request) return;
      setTools(list);
      setToolsStatus("ready");
    } catch {
      if (mine !== request) return;
      setToolsStatus("failed");
    }
  }

  // Lê as ferramentas ao abrir, ao trocar de conector e a cada aviso do servidor.
  createEffect(
    () => [props.connector.id, props.toolsTick] as const,
    ([connectorId]) => {
      setConfirmRemove(false);
      void loadTools(connectorId);
    },
  );

  const changed = createMemo(() => tools().filter((tool) => tool.changedSinceApproval && tool.decision === "ask"));
  const errorKey = createMemo(() => {
    const code = connectorErrorCode(props.connector.errorCode);
    return code === undefined ? undefined : (`connectors.errorCode.${code}` as TranslationKey);
  });

  async function decide(tool: ConnectorTool, decision: ConnectorToolDecision) {
    if (tool.decision === decision || busy() !== undefined) return;
    setBusy(tool.id);
    setNotice(undefined);
    try {
      const updated = await props.api.decide(props.connector.id, tool, decision);
      setTools((old) => old.map((item) => (item.id === updated.id ? updated : item)));
      setNotice({ key: `connectors.detail.decided.${decision}` as TranslationKey });
    } catch (cause) {
      const failure = connectorFailure(cause);
      if (failure.kind === "conflict" || failure.kind === "notFound") {
        await loadTools(props.connector.id);
        setNotice({ key: "connectors.detail.toolChanged" });
      } else
        setNotice({
          key: failure.kind === "offline" ? "connectors.errors.offline" : "connectors.errors.save",
          danger: true,
        });
    } finally {
      setBusy(undefined);
    }
  }

  async function act(name: string, run: () => Promise<void>) {
    if (busy() !== undefined) return;
    setBusy(name);
    setNotice(undefined);
    try {
      await run();
    } catch (cause) {
      const failure = connectorFailure(cause);
      setNotice({
        key:
          failure.kind === "conflict"
            ? "connectors.errors.conflict"
            : failure.kind === "offline"
              ? "connectors.errors.offline"
              : "connectors.errors.save",
        danger: failure.kind !== "conflict",
      });
    } finally {
      setBusy(undefined);
    }
  }

  const sync = () =>
    act("sync", async () => {
      const connector = await props.api.sync(props.connector.id);
      props.onChanged(connector);
      setNotice({ key: "connectors.detail.syncing" });
    });

  const toggle = () =>
    act("toggle", async () => {
      const enabled = props.connector.state === "disabled";
      const connector = await props.api.patch(props.connector, { enabled });
      props.onChanged(connector);
      setNotice({ key: enabled ? "connectors.detail.enabled" : "connectors.detail.disabled" });
    });

  const remove = () => {
    if (!confirmRemove()) {
      setConfirmRemove(true);
      return;
    }
    void act("remove", async () => {
      await props.api.remove(props.connector.id);
      props.onRemoved(props.connector);
    });
  };

  const authLabel = () => i18n.t(`connectors.auth.${props.connector.authKind}` as TranslationKey);
  const host = () => {
    try {
      return new URL(props.connector.url).host;
    } catch {
      return props.connector.url;
    }
  };

  return (
    <aside
      id={props.id}
      class="rt-detail cn-detail"
      aria-labelledby={props.titleId}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          props.onClose();
        }
      }}
    >
      <div class="rt-detail-head">
        <span class="cn-logo" aria-hidden="true">
          <Icon name="puzzle" />
        </span>
        <div class="rt-detail-who">
          <h2 id={props.titleId} tabindex="-1">
            {props.connector.name}
          </h2>
          <ConnectorStateLabel connector={props.connector} />
        </div>
        <Button
          size="sm"
          variant="ghost"
          icon="x"
          aria-label={i18n.t("connectors.detail.close")}
          onClick={() => props.onClose()}
        />
      </div>

      <Show when={notice()}>
        {(value) => (
          <div
            class={["notice", "cn-notice", { danger: value().danger === true }]}
            role={value().danger ? "alert" : "status"}
          >
            <Icon name={value().danger ? "alert-circle" : "info-circle"} />
            <span class="notice-text">{i18n.t(value().key)}</span>
          </div>
        )}
      </Show>

      <div class="rt-sec">
        <span class="rt-sec-title">{i18n.t("connectors.detail.connection")}</span>
        <dl class="cn-pairs">
          <dt>{i18n.t("connectors.detail.auth")}</dt>
          <dd>{authLabel()}</dd>
          <dt>{i18n.t("connectors.detail.address")}</dt>
          <dd class="mono cn-break">{host()}</dd>
          <dt>{i18n.t("connectors.detail.usedBy")}</dt>
          <dd>
            <Show when={props.usedBy.length > 0} fallback={i18n.t("connectors.usedByNone")}>
              {props.usedBy.join(", ")}
            </Show>
          </dd>
        </dl>
        <Show when={errorKey()}>
          {(key) => (
            <div class="notice danger cn-notice" role="note">
              <Icon name="alert-circle" />
              <span class="notice-text">{i18n.t(key())}</span>
            </div>
          )}
        </Show>
        <p class="cap">{i18n.t("connectors.detail.tokenNote")}</p>
      </div>

      <div class="rt-sec">
        <span class="rt-sec-title" id={`cn-tools-${ids}`}>
          {i18n.t("connectors.detail.tools", { count: props.connector.toolCount })}
        </span>
        <Show when={changed().length > 0}>
          <div class="notice warn cn-notice" role="note">
            <Icon name="alert-triangle" />
            <span class="notice-text">{i18n.t("connectors.detail.changedNotice", { count: changed().length })}</span>
          </div>
        </Show>
        <Show when={toolsStatus() === "loading" && tools().length === 0}>
          <p class="cap" role="status">
            {i18n.t("connectors.loading")}
          </p>
        </Show>
        <Show when={toolsStatus() === "failed"}>
          <div class="notice danger cn-notice" role="alert">
            <Icon name="alert-circle" />
            <span class="notice-text">{i18n.t("connectors.errors.tools")}</span>
            <Button size="sm" variant="ghost" onClick={() => void loadTools(props.connector.id)}>
              {i18n.t("connectors.retry")}
            </Button>
          </div>
        </Show>
        <Show when={toolsStatus() === "ready" && tools().length === 0}>
          <p class="cap">{i18n.t("connectors.detail.noTools")}</p>
        </Show>
        <Show when={tools().length > 0}>
          <p class="cap">{i18n.t("connectors.detail.decisionHelp")}</p>
          <ul class="cn-tools" aria-labelledby={`cn-tools-${ids}`}>
            <For each={tools()}>
              {(tool) => (
                <li class="cn-tool" data-tool={tool.id}>
                  <div class="cn-tool-text">
                    <span class="mono cn-tool-name">{tool.remoteName}</span>
                    <Show when={tool.description !== ""}>
                      <span class="cap cn-tool-desc">{tool.description}</span>
                    </Show>
                    <span class="cn-tool-tags">
                      <For each={toolHints(tool.hints)}>
                        {(hint) => <Badge>{i18n.t(`connectors.hint.${hint}` as TranslationKey)}</Badge>}
                      </For>
                      <Show when={tool.changedSinceApproval && tool.decision === "ask"}>
                        <Badge tone="warn">{i18n.t("connectors.detail.changedBadge")}</Badge>
                      </Show>
                    </span>
                  </div>
                  <fieldset
                    class="scope cn-decision"
                    aria-label={i18n.t("connectors.detail.decisionLabel", { tool: tool.remoteName })}
                  >
                    <For each={DECISIONS}>
                      {(decision) => (
                        <button
                          type="button"
                          data-decision={decision}
                          aria-pressed={tool.decision === decision ? "true" : "false"}
                          disabled={busy() !== undefined}
                          onClick={() => void decide(tool, decision)}
                        >
                          <Icon name={DECISION_ICON[decision]} />
                          {i18n.t(`connectors.decision.${decision}` as TranslationKey)}
                        </button>
                      )}
                    </For>
                  </fieldset>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>

      <div class="rt-acts">
        <Show when={props.connector.authKind === "oauth" && props.connector.state !== "disabled"}>
          <Button
            size="sm"
            variant={needsAuthorization(props.connector) ? "primary" : "secondary"}
            icon="external-link"
            disabled={busy() !== undefined}
            onClick={() => props.onAuthorize(props.connector)}
          >
            {i18n.t("connectors.reauthorize")}
          </Button>
        </Show>
        <Show when={canSync(props.connector)}>
          <Button size="sm" variant="secondary" icon="refresh" loading={busy() === "sync"} onClick={() => void sync()}>
            {i18n.t("connectors.detail.sync")}
          </Button>
        </Show>
        <Button size="sm" variant="ghost" loading={busy() === "toggle"} onClick={() => void toggle()}>
          {props.connector.state === "disabled"
            ? i18n.t("connectors.detail.enable")
            : i18n.t("connectors.detail.disable")}
        </Button>
        <Button
          size="sm"
          variant={confirmRemove() ? "danger" : "secondary"}
          destructive={!confirmRemove()}
          icon="trash"
          loading={busy() === "remove"}
          onClick={remove}
        >
          {confirmRemove() ? i18n.t("connectors.detail.removeConfirm") : i18n.t("connectors.detail.remove")}
        </Button>
      </div>
      <Show when={confirmRemove()}>
        <p class="cap" role="status">
          {props.connector.authKind === "oauth"
            ? i18n.t("connectors.detail.removeOauthHint")
            : i18n.t("connectors.detail.removeHint")}
        </p>
      </Show>
    </aside>
  );
}
