/**
 * Seção "Conectores" na tela do bot (tela 17 · regras por ferramenta, spec M4-01 [4.1.4]): para cada projeto ativo
 * do bot, os conectores MCP do projeto com o interruptor que libera o conector para este bot (`mcp:<slug>` no
 * conjunto `bot_tool_grant` do bot no projeto) e, aberto, cada ferramenta com o interruptor que a bloqueia só para
 * este bot (`deny:mcp.<slug>.<ferramenta>`).
 *
 * A decisão de cada ferramenta (Permitir, Perguntar, Bloquear) é do projeto e fica no detalhe do conector; aqui ela
 * aparece como etiqueta. Uma ferramenta bloqueada para todos não pode ser liberada por bot.
 *
 * Cada mudança vale na hora (sem "Salvar"): o `PUT` substitui o conjunto com a versão lida e leva `Idempotency-Key`;
 * um 409 recarrega o projeto e avisa. As outras regras do conjunto (git, curinga) passam intactas.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Badge, Button, Icon, Switch as Toggle } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, createStore, createUniqueId, For, Show } from "solid-js";

import {
  type Connector,
  type ConnectorApi,
  type ConnectorTool,
  connectorFailure,
  sortConnectors,
} from "../lib/bots/connectors.ts";
import {
  type BotToolGrants,
  type GrantApi,
  hasConnectorGrant,
  isToolDenied,
  withConnectorGrant,
  withToolDenied,
} from "../lib/bots/grants.ts";
import { useBotProjects } from "../lib/bots/projects.ts";
import { ConnectorStateLabel } from "./connectors/ConnectorState.tsx";
import "./connectors/connectors.css";

export interface BotPermissionsProps {
  readonly botId: string;
  readonly connectors: ConnectorApi | undefined;
  readonly grants: GrantApi | undefined;
}

interface ProjectEntry {
  readonly status: "loading" | "ready" | "failed";
  readonly grants?: BotToolGrants | undefined;
  readonly connectors: readonly Connector[];
}

type Notice = { readonly key: TranslationKey; readonly danger?: boolean };

export function BotPermissions(props: BotPermissionsProps): JSX.Element {
  const i18n = useI18n();
  const ids = createUniqueId();
  const botProjects = useBotProjects();
  const [entries, setEntries] = createStore<Record<string, ProjectEntry>>({});
  const [tools, setTools] = createStore<Record<string, readonly ConnectorTool[] | "loading" | "failed">>({});
  const [expanded, setExpanded] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<Notice>();

  const projects = createMemo(() =>
    (botProjects?.state.items ?? [])
      .filter((project) => project.archivedAt === undefined && project.botIds.includes(props.botId))
      .sort((a, b) => Number(a.personal) - Number(b.personal) || a.name.localeCompare(b.name)),
  );
  const projectName = (projectId: string) => {
    const project = botProjects?.byId(projectId);
    if (project === undefined) return "";
    return project.personal ? i18n.t("botProjects.personal") : project.name;
  };

  async function loadProject(projectId: string) {
    const connectors = props.connectors;
    const grants = props.grants;
    if (connectors === undefined || grants === undefined) return;
    setEntries((draft) => {
      const old = draft[projectId];
      draft[projectId] = { status: "loading", grants: old?.grants, connectors: old?.connectors ?? [] };
    });
    try {
      const [set, list] = await Promise.all([grants.get(props.botId, projectId), connectors.list(projectId)]);
      setEntries((draft) => {
        draft[projectId] = { status: "ready", grants: set, connectors: sortConnectors(list) };
      });
    } catch {
      setEntries((draft) => {
        const old = draft[projectId];
        draft[projectId] = { status: "failed", grants: old?.grants, connectors: old?.connectors ?? [] };
      });
    }
  }

  createEffect(
    () => projects().map((project) => project.id),
    (list) => {
      for (const projectId of list) if (entries[projectId] === undefined) void loadProject(projectId);
    },
  );

  async function loadTools(connectorId: string) {
    const api = props.connectors;
    if (api === undefined) return;
    setTools((draft) => {
      draft[connectorId] = "loading";
    });
    try {
      const list = await api.tools(connectorId);
      setTools((draft) => {
        draft[connectorId] = list;
      });
    } catch {
      setTools((draft) => {
        draft[connectorId] = "failed";
      });
    }
  }

  const toggleTools = (connectorId: string) => {
    if (expanded() === connectorId) {
      setExpanded(undefined);
      return;
    }
    setExpanded(connectorId);
    if (tools[connectorId] === undefined || tools[connectorId] === "failed") void loadTools(connectorId);
  };

  /** Troca o conjunto inteiro do bot no projeto; 409 recarrega e avisa. */
  async function save(projectId: string, next: (rules: readonly string[]) => string[], done: TranslationKey) {
    const api = props.grants;
    const current = entries[projectId]?.grants;
    if (api === undefined || current === undefined || busy()) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const updated = await api.put(props.botId, projectId, current, next(current.rules));
      setEntries((draft) => {
        const old = draft[projectId];
        if (old !== undefined) draft[projectId] = { ...old, grants: updated };
      });
      setNotice({ key: done });
    } catch (cause) {
      const failure = connectorFailure(cause);
      if (failure.kind === "conflict" || failure.kind === "notFound") {
        await loadProject(projectId);
        setNotice({ key: failure.kind === "conflict" ? "connectors.bot.changed" : "connectors.bot.unlinked" });
      } else
        setNotice({
          key: failure.kind === "offline" ? "connectors.errors.offline" : "connectors.errors.save",
          danger: true,
        });
    } finally {
      setBusy(false);
    }
  }

  const rules = (projectId: string) => entries[projectId]?.grants?.rules ?? [];

  return (
    <section class="fsec cn-bot" aria-labelledby={`cn-bot-title-${ids}`}>
      <h3 id={`cn-bot-title-${ids}`}>
        <Icon name="puzzle" /> {i18n.t("connectors.bot.title")}
      </h3>
      <p class="cap">{i18n.t("connectors.bot.help")}</p>
      <Show when={notice()}>
        {(value) => (
          <div class={["notice", { danger: value().danger === true }]} role={value().danger ? "alert" : "status"}>
            <Icon name={value().danger ? "alert-circle" : "info-circle"} />
            <span class="notice-text">{i18n.t(value().key)}</span>
          </div>
        )}
      </Show>
      <Show when={props.connectors === undefined || props.grants === undefined}>
        <div class="notice" role="status">
          <Icon name="plug-x" />
          <span class="notice-text">{i18n.t("connectors.bot.offline")}</span>
        </div>
      </Show>
      <Show when={props.connectors !== undefined && props.grants !== undefined && projects().length === 0}>
        <p class="cap">{i18n.t("connectors.bot.noProjects")}</p>
      </Show>
      <For each={props.connectors !== undefined && props.grants !== undefined ? projects() : []}>
        {(project) => (
          <div class="cn-bot-project" data-project={project.id}>
            <h4 class="cn-bot-project-name">{projectName(project.id)}</h4>
            <Show when={entries[project.id]?.status === "loading" && entries[project.id]?.grants === undefined}>
              <p class="cap" role="status">
                {i18n.t("connectors.loading")}
              </p>
            </Show>
            <Show when={entries[project.id]?.status === "failed"}>
              <div class="notice danger" role="alert">
                <Icon name="alert-circle" />
                <span class="notice-text">{i18n.t("connectors.errors.load")}</span>
                <Button size="sm" variant="ghost" onClick={() => void loadProject(project.id)}>
                  {i18n.t("connectors.retry")}
                </Button>
              </div>
            </Show>
            <Show when={entries[project.id]?.status === "ready" && entries[project.id]?.connectors.length === 0}>
              <p class="cap">{i18n.t("connectors.bot.none")}</p>
            </Show>
            <ul class="cn-bot-list">
              <For each={entries[project.id]?.connectors ?? []}>
                {(connector) => {
                  const granted = () => hasConnectorGrant(rules(project.id), connector.slug);
                  const toolsId = `cn-bot-tools-${ids}-${connector.id}`;
                  const list = () => {
                    const value = tools[connector.id];
                    return Array.isArray(value) ? (value as readonly ConnectorTool[]) : [];
                  };
                  return (
                    <li class="cn-bot-row" data-connector={connector.id}>
                      <div class="cn-bot-head">
                        <div class="cn-bot-text">
                          <b>{connector.name}</b>
                          <ConnectorStateLabel connector={connector} />
                        </div>
                        <Show when={granted()}>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={expanded() === connector.id ? "chevron-up" : "chevron-down"}
                            aria-expanded={expanded() === connector.id ? "true" : "false"}
                            aria-controls={toolsId}
                            onClick={() => toggleTools(connector.id)}
                          >
                            {i18n.t("connectors.bot.tools", { count: connector.toolCount })}
                          </Button>
                        </Show>
                        <Toggle
                          aria-label={i18n.t("connectors.bot.grantLabel", {
                            name: connector.name,
                            project: projectName(project.id),
                          })}
                          checked={granted()}
                          disabled={busy() || entries[project.id]?.grants === undefined}
                          onChange={(checked) =>
                            void save(
                              project.id,
                              (current) => withConnectorGrant(current, connector.slug, checked),
                              checked ? "connectors.bot.granted" : "connectors.bot.revoked",
                            )
                          }
                        />
                      </div>
                      <Show when={granted() && expanded() === connector.id}>
                        <div id={toolsId} class="cn-bot-tools">
                          <Show when={tools[connector.id] === "loading"}>
                            <p class="cap" role="status">
                              {i18n.t("connectors.loading")}
                            </p>
                          </Show>
                          <Show when={tools[connector.id] === "failed"}>
                            <p class="cap" role="alert">
                              {i18n.t("connectors.errors.tools")}
                            </p>
                          </Show>
                          <Show when={Array.isArray(tools[connector.id]) && list().length === 0}>
                            <p class="cap">{i18n.t("connectors.detail.noTools")}</p>
                          </Show>
                          <ul class="cn-bot-tool-list">
                            <For each={list()}>
                              {(tool) => (
                                <li class="cn-bot-tool" data-tool={tool.id}>
                                  <span class="cn-bot-tool-text">
                                    <span class="mono">{tool.remoteName}</span>
                                    <Badge
                                      tone={
                                        tool.decision === "deny"
                                          ? "danger"
                                          : tool.decision === "allow"
                                            ? "success"
                                            : "neutral"
                                      }
                                    >
                                      {i18n.t(`connectors.decision.${tool.decision}` as TranslationKey)}
                                    </Badge>
                                  </span>
                                  <Toggle
                                    aria-label={i18n.t("connectors.bot.toolLabel", { tool: tool.remoteName })}
                                    checked={tool.decision !== "deny" && !isToolDenied(rules(project.id), tool.name)}
                                    disabled={busy() || tool.decision === "deny"}
                                    onChange={(checked) =>
                                      void save(
                                        project.id,
                                        (current) => withToolDenied(current, tool.name, !checked),
                                        checked ? "connectors.bot.toolAllowed" : "connectors.bot.toolBlocked",
                                      )
                                    }
                                  />
                                </li>
                              )}
                            </For>
                          </ul>
                        </div>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </div>
        )}
      </For>
    </section>
  );
}
