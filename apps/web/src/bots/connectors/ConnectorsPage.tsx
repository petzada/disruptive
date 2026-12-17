/**
 * Conectores MCP de um projeto de bots (tela 16, spec M4-01 [4.1.4]), em `/connectors` (primeiro projeto ativo,
 * com o seletor no cabeçalho) e `/bot-projects/:projectId/connectors`. Tile "Conectores" em Ferramentas.
 *
 * - Tabela "Servidores MCP": servidor, estado (conectando, conectado, token venceu, erro, desligado), número de
 *   ferramentas e os bots que usam (os que têm `mcp:<slug>` no projeto). O nome é o botão que abre o detalhe
 *   ao lado; setas, Home e End andam entre as linhas.
 * - Token vencido ganha um aviso vermelho acima da tabela com "Reautorizar", que reabre o OAuth no navegador.
 * - Remover revoga o token no Vault e tira a linha; um aviso diz o que aconteceu.
 * - Ao vivo: `connector.changed` e `connector-tools.changed` do projeto recarregam a lista e o detalhe.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, Spinner } from "@disruptive/ui";
import { useNavigate, useParams } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
  useContext,
} from "solid-js";

import {
  type Connector,
  type ConnectorApi,
  connectorEvent,
  connectorFailure,
  connectorView,
  needsAuthorization,
  sortConnectors,
} from "../../lib/bots/connectors.ts";
import { InboxContext } from "../../lib/bots/conversation.ts";
import { type GrantApi, hasConnectorGrant } from "../../lib/bots/grants.ts";
import { type BotProject, useBotProjects } from "../../lib/bots/projects.ts";
import { useBotRoster } from "../../lib/bots/roster.ts";
import { openExternal } from "../../lib/terminal/open.ts";
import { UiModeSwitch } from "../../shell/UiModeSwitch.tsx";
import { rowKeyTarget } from "../skills/SkillsPage.tsx";
import { AddConnectorSheet } from "./AddConnectorSheet.tsx";
import { ConnectorDetail } from "./ConnectorDetail.tsx";
import { ConnectorStateLabel } from "./ConnectorState.tsx";
import "../../settings/settings.css";
import "./connectors.css";

export const connectorsPath = (projectId: string) => `/bot-projects/${encodeURIComponent(projectId)}/connectors`;

/** A rota. A API e os eventos vêm do contexto da DM (os mesmos das Rotinas e das Skills). */
export function ConnectorsPage(): JSX.Element {
  const params = useParams<{ projectId?: string }>();
  const navigate = useNavigate();
  const inbox = useContext(InboxContext);
  return (
    <Connectors
      projectId={params.projectId === undefined ? undefined : decodeURIComponent(params.projectId)}
      api={inbox?.api?.connectors}
      grants={inbox?.api?.grants}
      listen={inbox?.listen}
      navigate={(path) => navigate(path)}
      openUrl={openExternal}
    />
  );
}

export interface ConnectorsProps {
  /** Sem projeto (`/connectors`), mostra o primeiro ativo (Pessoal por último). */
  readonly projectId?: string | undefined;
  readonly api: ConnectorApi | undefined;
  readonly grants: GrantApi | undefined;
  /** Quadros ao vivo do servidor. Devolve o cancelamento. */
  readonly listen?: ((listener: (frame: unknown) => void) => () => void) | undefined;
  readonly navigate: (path: string) => void;
  /** Abre uma URL no navegador do sistema (a autorização OAuth). */
  readonly openUrl: (url: string) => void;
}

type Status = "loading" | "ready" | "failed" | "offline";

/** Projetos do seletor: os com nome de A a Z, Pessoal por último, arquivados fora. */
function activeProjects(items: readonly BotProject[]): BotProject[] {
  const collator = new Intl.Collator(undefined, { sensitivity: "base" });
  return items
    .filter((project) => project.archivedAt === undefined)
    .sort(
      (a, b) => Number(a.personal) - Number(b.personal) || collator.compare(a.name, b.name) || a.id.localeCompare(b.id),
    );
}

export function Connectors(props: ConnectorsProps): JSX.Element {
  const i18n = useI18n();
  const projects = useBotProjects();
  const roster = useBotRoster();
  const ids = createUniqueId();
  const panelId = `cn-detail-${ids}`;
  const titleId = `cn-detail-title-${ids}`;
  const pickerId = `cn-project-${ids}`;
  const [items, setItems] = createSignal<Connector[]>([]);
  const [status, setStatus] = createSignal<Status>("loading");
  const [selectedId, setSelectedId] = createSignal<string>();
  const [adding, setAdding] = createSignal<{ readonly resume?: Connector }>();
  const [notice, setNotice] = createSignal<{ readonly key: TranslationKey; readonly name?: string }>();
  /** slug → ids dos bots com `mcp:<slug>` neste projeto. */
  const [usage, setUsage] = createSignal<Readonly<Record<string, readonly string[]>>>({});
  const [toolsTick, setToolsTick] = createSignal(0);
  let request = 0;

  const available = createMemo(() => activeProjects(projects?.state.items ?? []));
  const projectId = createMemo(() => (props.projectId ?? available()[0]?.id)?.toLowerCase());
  const project = createMemo(() => {
    const id = projectId();
    return id === undefined ? undefined : projects?.byId(id);
  });
  const projectName = () => {
    const current = project();
    if (current === undefined) return "";
    return current.personal ? i18n.t("botProjects.personal") : current.name;
  };
  const selected = createMemo(() => items().find((item) => item.id === selectedId()));
  const expired = createMemo(() => items().filter((item) => item.state === "expired"));
  const botName = (botId: string) => roster?.byId(botId)?.name ?? i18n.t("connectors.unknownBot");
  const usedBy = (connector: Connector) => (usage()[connector.slug] ?? []).map(botName);

  async function loadUsage(id: string, list: readonly Connector[]) {
    const grants = props.grants;
    const botIds = projects?.byId(id)?.botIds ?? [];
    if (grants === undefined || botIds.length === 0 || list.length === 0) {
      setUsage({});
      return;
    }
    const sets = await Promise.all(
      botIds.map((botId) =>
        grants.get(botId, id).then(
          (value) => ({ botId, rules: value.rules }),
          () => ({ botId, rules: [] as readonly string[] }),
        ),
      ),
    );
    const next: Record<string, string[]> = {};
    for (const connector of list) {
      next[connector.slug] = sets.filter((set) => hasConnectorGrant(set.rules, connector.slug)).map((set) => set.botId);
    }
    setUsage(next);
  }

  async function load(id = projectId()) {
    const api = props.api;
    if (api === undefined) {
      setStatus("offline");
      return;
    }
    if (id === undefined) return;
    const mine = ++request;
    if (items().length === 0) setStatus("loading");
    try {
      const list = sortConnectors(await api.list(id));
      if (mine !== request) return;
      setItems(list);
      setStatus("ready");
      void loadUsage(id, list);
    } catch (cause) {
      if (mine !== request) return;
      setStatus(connectorFailure(cause).kind === "offline" ? "offline" : "failed");
    }
  }

  createEffect(
    () => projectId(),
    (id) => {
      setItems([]);
      setSelectedId(undefined);
      setNotice(undefined);
      if (id !== undefined || props.api === undefined) void load(id);
    },
  );

  // Ao vivo: um aviso do servidor sobre um conector deste projeto recarrega a lista (e o detalhe aberto).
  const stop = props.listen?.((frame) => {
    const event = connectorEvent(frame);
    if (event === undefined) return;
    if (event.type === "resync") {
      void load();
      setToolsTick((value) => value + 1);
      return;
    }
    if (event.data.projectId.toLowerCase() !== projectId()) return;
    if (event.type === "connector-tools.changed" && event.data.connectorId === selectedId())
      setToolsTick((value) => value + 1);
    void load();
  });
  onCleanup(() => stop?.());

  const focusTitle = () => queueMicrotask(() => document.getElementById(titleId)?.focus());
  const focusRow = (connectorId: string) =>
    queueMicrotask(() => document.querySelector<HTMLButtonElement>(`[data-connector="${connectorId}"]`)?.focus());

  const open = (connector: Connector) => {
    setSelectedId(connector.id);
    setNotice(undefined);
    focusTitle();
  };
  const close = () => {
    const id = selectedId();
    setSelectedId(undefined);
    if (id !== undefined) focusRow(id);
  };
  const replace = (connector: Connector) =>
    setItems((old) => sortConnectors(old.map((item) => (item.id === connector.id ? connector : item))));

  const onRowKey = (event: KeyboardEvent & { currentTarget: HTMLButtonElement }) => {
    if (event.key === "Escape" && selectedId() !== undefined) {
      event.preventDefault();
      setSelectedId(undefined);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const table = event.currentTarget.closest("table");
    const rows = table === null ? [] : Array.from(table.querySelectorAll<HTMLButtonElement>(".cn-name"));
    const next = rowKeyTarget(event.key, rows.indexOf(event.currentTarget), rows.length);
    if (next === undefined) return;
    event.preventDefault();
    rows[next]?.focus();
  };

  const authLine = (connector: Connector) => {
    let host = connector.url;
    try {
      host = new URL(connector.url).host;
    } catch {
      // Fica a URL como veio.
    }
    return `${i18n.t(`connectors.auth.${connector.authKind}` as TranslationKey)} · ${host}`;
  };

  return (
    <div class="ap-page cn-page">
      <header class="thread-head ap-page-head">
        <Icon name="puzzle" />
        <div class="who">
          <b class="ellipsis">
            <Show when={project()} fallback={i18n.t("connectors.title")}>
              {i18n.t("connectors.titleIn", { project: projectName() })}
            </Show>
          </b>
          <span class="cap">{i18n.t("connectors.subtitle", { count: items().length })}</span>
        </div>
        <span class="ap-head-spacer" />
        <Show when={available().length > 0}>
          <label class="bd-picker" for={pickerId}>
            <span class="cap">{i18n.t("connectors.projectLabel")}</span>
            <select
              id={pickerId}
              class="text"
              value={projectId() ?? ""}
              onChange={(event) => props.navigate(connectorsPath(event.currentTarget.value))}
            >
              <For each={available()}>
                {(item) => (
                  <option value={item.id}>{item.personal ? i18n.t("botProjects.personal") : item.name}</option>
                )}
              </For>
            </select>
          </label>
        </Show>
        <UiModeSwitch />
        <Button
          variant="primary"
          icon="plus"
          disabled={props.api === undefined || projectId() === undefined}
          onClick={() => setAdding({})}
        >
          {i18n.t("connectors.add.open")}
        </Button>
      </header>
      <div class="ap-scroll">
        <div class={["rt-layout", "cn-layout", { "with-detail": selected() !== undefined }]}>
          <div class="cn-main">
            <p class="cap cn-intro">{i18n.t("connectors.intro")}</p>
            <Show when={notice()}>
              {(value) => (
                <div class="notice cn-notice" role="status">
                  <Icon name="circle-check" />
                  <span class="notice-text">{i18n.t(value().key, { name: value().name ?? "" })}</span>
                </div>
              )}
            </Show>
            <Switch>
              <Match when={props.api === undefined || status() === "offline"}>
                <div class="empty cn-empty">
                  <div class="empty-ico">
                    <Icon name="plug-x" />
                  </div>
                  <h2 class="empty-title">{i18n.t("connectors.offline.title")}</h2>
                  <p class="empty-text">{i18n.t("connectors.offline.text")}</p>
                </div>
              </Match>
              <Match when={projectId() === undefined && (projects?.state.status ?? "ready") === "loading"}>
                <div class="bot-empty-page" role="status">
                  <Spinner label={i18n.t("connectors.loading")} />
                </div>
              </Match>
              <Match when={projectId() === undefined}>
                <div class="empty cn-empty">
                  <div class="empty-ico">
                    <Icon name="folder" />
                  </div>
                  <h2 class="empty-title">{i18n.t("connectors.noProjects")}</h2>
                </div>
              </Match>
              <Match when={status() === "loading" && items().length === 0}>
                <p class="cap" role="status">
                  {i18n.t("connectors.loading")}
                </p>
              </Match>
              <Match when={status() === "failed"}>
                <div class="notice danger cn-notice" role="alert">
                  <Icon name="alert-circle" />
                  <span class="notice-text">{i18n.t("connectors.errors.load")}</span>
                  <Button size="sm" variant="ghost" onClick={() => void load()}>
                    {i18n.t("connectors.retry")}
                  </Button>
                </div>
              </Match>
              <Match when={items().length === 0}>
                <div class="empty cn-empty">
                  <div class="empty-ico">
                    <Icon name="puzzle" />
                  </div>
                  <h2 class="empty-title">{i18n.t("connectors.empty.title")}</h2>
                  <p class="empty-text">{i18n.t("connectors.empty.text")}</p>
                  <div class="actions">
                    <Button variant="secondary" icon="plus" onClick={() => setAdding({})}>
                      {i18n.t("connectors.add.open")}
                    </Button>
                  </div>
                </div>
              </Match>
              <Match when={true}>
                <For each={expired()}>
                  {(connector) => (
                    <div class="notice danger cn-notice" role="alert" data-expired={connector.id}>
                      <Icon name="alert-circle" />
                      <span class="notice-text">
                        {i18n.t("connectors.expiredNotice", {
                          name: connector.name,
                          count: connector.toolCount,
                          bots: usedBy(connector).length,
                        })}
                      </span>
                      <Show when={connector.authKind === "oauth"}>
                        <Button size="sm" variant="secondary" onClick={() => setAdding({ resume: connector })}>
                          {i18n.t("connectors.reauthorize")}
                        </Button>
                      </Show>
                    </div>
                  )}
                </For>
                <div class="vault-bar">
                  <b class="cn-bar-title">{i18n.t("connectors.servers")}</b>
                  <span class="cap">{String(items().length)}</span>
                </div>
                <div class="cn-table-wrap">
                  <table class="ktable rt-table cn-table">
                    <thead>
                      <tr>
                        <th scope="col">{i18n.t("connectors.col.server")}</th>
                        <th scope="col">{i18n.t("connectors.col.state")}</th>
                        <th scope="col" class="num">
                          {i18n.t("connectors.col.tools")}
                        </th>
                        <th scope="col">{i18n.t("connectors.col.usedBy")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={items()}>
                        {(connector) => (
                          <tr class={{ selected: selectedId() === connector.id }}>
                            <td>
                              <button
                                type="button"
                                class="cn-name"
                                data-connector={connector.id}
                                aria-expanded={selectedId() === connector.id ? "true" : "false"}
                                aria-controls={selectedId() === connector.id ? panelId : undefined}
                                onClick={() => open(connector)}
                                onKeyDown={onRowKey}
                              >
                                <span class="cn-logo" aria-hidden="true">
                                  <Icon name="puzzle" />
                                </span>
                                <span class="cn-name-text">
                                  <span class="ellipsis cn-name-title">{connector.name}</span>
                                  <span class="cap ellipsis">{authLine(connector)}</span>
                                </span>
                              </button>
                            </td>
                            <td>
                              <span class="cn-state-cell">
                                <ConnectorStateLabel connector={connector} />
                                <Show
                                  when={needsAuthorization(connector) && connectorView(connector.state) !== "expired"}
                                >
                                  <Button size="sm" variant="ghost" onClick={() => setAdding({ resume: connector })}>
                                    {i18n.t("connectors.signIn")}
                                  </Button>
                                </Show>
                              </span>
                            </td>
                            <td class="num">
                              <Show when={connector.state === "ok" || connector.toolCount > 0} fallback="—">
                                {String(connector.toolCount)}
                              </Show>
                            </td>
                            <td class="used">
                              <span class="ellipsis">
                                <Show when={usedBy(connector).length > 0} fallback={i18n.t("connectors.usedByNone")}>
                                  {usedBy(connector).join(", ")}
                                </Show>
                              </span>
                            </td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
                <p class="cap cn-hint">{i18n.t("connectors.keyboardHint")}</p>
              </Match>
            </Switch>
          </div>
          <Show when={selected() !== undefined && props.api}>
            {(api) => (
              <Show when={selected()}>
                {(connector) => (
                  <ConnectorDetail
                    id={panelId}
                    titleId={titleId}
                    connector={connector()}
                    api={api()}
                    toolsTick={toolsTick()}
                    usedBy={usedBy(connector())}
                    onClose={close}
                    onChanged={replace}
                    onAuthorize={(target) => setAdding({ resume: target })}
                    onRemoved={(target) => {
                      setItems((old) => old.filter((item) => item.id !== target.id));
                      setSelectedId(undefined);
                      setNotice({
                        key: target.authKind === "oauth" ? "connectors.removed.oauth" : "connectors.removed.plain",
                        name: target.name,
                      });
                      void load();
                    }}
                  />
                )}
              </Show>
            )}
          </Show>
        </div>
      </div>
      <Show when={props.api}>
        {(api) => (
          <Show when={projectId()}>
            {(id) => (
              <AddConnectorSheet
                open={adding() !== undefined}
                projectId={id()}
                projectName={projectName()}
                api={api()}
                current={(connectorId) => items().find((item) => item.id === connectorId)}
                resume={adding()?.resume}
                openUrl={props.openUrl}
                onClose={() => {
                  setAdding(undefined);
                  void load();
                }}
                onDone={(connector, message) => {
                  setAdding(undefined);
                  setNotice({ key: message, name: connector.name });
                  void load();
                }}
              />
            )}
          </Show>
        )}
      </Show>
    </div>
  );
}
