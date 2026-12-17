/**
 * Ferramentas em tiles (spec M3-08 [3.8.3], `docs/07` §I1), em `/tools`: Tarefas, Rotinas, Memória, Skills (M4-08), Conectores (M4-01),
 * WhatsApp (M4-03),
 * Uso e custo, Cofre de chaves e Auditoria, cada um com ícone, título, descrição curta e, quando faz sentido, um número.
 * Sem tela própria no design: montado com o cabeçalho das telas de bots e o cartão (`.utile` da tela 18).
 *
 * - A Auditoria é detalhe técnico: aparece só no modo Avançado (o modo simples diz onde ela está).
 * - Teclado: Tab passa por todos os tiles; as setas andam na grade (↑/↓ pulam uma linha), Home e End vão às pontas.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, type IconName } from "@disruptive/ui";
import { useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, onSettled, Show, useContext } from "solid-js";

import { InboxContext } from "../lib/bots/conversation.ts";
import { type BotProject, useBotProjects } from "../lib/bots/projects.ts";
import { useUiMode } from "../lib/prefs/uiMode.ts";
import { settingsPath } from "../settings/sections.ts";
import { SimpleModeHint, UiModeSwitch } from "../shell/UiModeSwitch.tsx";

export const toolIds = [
  "tasks",
  "routines",
  "memory",
  "skills",
  "connectors",
  "whatsapp",
  "usage",
  "vault",
  "audit",
] as const;
export type ToolId = (typeof toolIds)[number];

/** Só no modo Avançado. */
const ADVANCED_ONLY: ReadonlySet<ToolId> = new Set<ToolId>(["audit"]);

export const TOOL_ICONS: Readonly<Record<ToolId, IconName>> = {
  tasks: "list-check",
  routines: "calendar-time",
  memory: "brain",
  skills: "book",
  connectors: "puzzle",
  whatsapp: "brand-whatsapp",
  usage: "bolt",
  vault: "lock",
  audit: "shield-check",
};

/** Os tiles visíveis no modo, na ordem da grade. */
export function visibleTools(advanced: boolean): ToolId[] {
  return toolIds.filter((id) => advanced || !ADVANCED_ONLY.has(id));
}

/** O projeto que a Memória abre: o primeiro ativo, com Pessoal por último (a mesma regra do quadro). */
export function memoryProject(items: readonly BotProject[]): BotProject | undefined {
  const collator = new Intl.Collator(undefined, { sensitivity: "base" });
  return items
    .filter((project) => project.archivedAt === undefined)
    .sort(
      (a, b) => Number(a.personal) - Number(b.personal) || collator.compare(a.name, b.name) || a.id.localeCompare(b.id),
    )[0];
}

/** Para onde vai cada tile. */
export function toolPath(id: ToolId, projects: readonly BotProject[] = []): string {
  switch (id) {
    case "tasks":
      return "/board";
    case "routines":
      return "/routines";
    case "memory": {
      const project = memoryProject(projects);
      return project === undefined ? "/bot-projects/new" : `/bot-projects/${encodeURIComponent(project.id)}`;
    }
    case "skills":
      return "/skills";
    case "connectors": {
      const project = memoryProject(projects);
      return project === undefined ? "/connectors" : `/bot-projects/${encodeURIComponent(project.id)}/connectors`;
    }
    case "whatsapp":
      return "/whatsapp";
    case "usage":
      return settingsPath("usage");
    case "vault":
      return settingsPath("keys");
    case "audit":
      return settingsPath("audit");
  }
}

/**
 * O tile que recebe o foco com a tecla `key`, saindo de `index` numa grade de `count` tiles e `columns` colunas.
 * `undefined`: a tecla não anda na grade (ou já está na ponta).
 */
export function gridKeyTarget(key: string, index: number, count: number, columns: number): number | undefined {
  if (count <= 0) return undefined;
  const cols = Math.max(1, columns);
  let next: number;
  switch (key) {
    case "ArrowRight":
      next = index + 1;
      break;
    case "ArrowLeft":
      next = index - 1;
      break;
    case "ArrowDown":
      next = index + cols;
      break;
    case "ArrowUp":
      next = index - cols;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = count - 1;
      break;
    default:
      return undefined;
  }
  return next >= 0 && next < count && next !== index ? next : undefined;
}

/** Colunas da grade como estão na tela: os tiles na mesma altura do primeiro. */
function columnsOf(tiles: readonly HTMLElement[]): number {
  const top = tiles[0]?.offsetTop;
  if (top === undefined) return 1;
  return Math.max(1, tiles.filter((tile) => tile.offsetTop === top).length);
}

/** A rota `/tools`. */
export function ToolsHubPage(): JSX.Element {
  const navigate = useNavigate();
  return <ToolsHub navigate={(path) => navigate(path)} />;
}

/** A grade, sem roteador (os testes passam `navigate`). */
export function ToolsHub(props: { readonly navigate: (path: string) => void }): JSX.Element {
  const i18n = useI18n();
  const uiMode = useUiMode();
  const botProjects = useBotProjects();
  const routinesApi = useContext(InboxContext)?.api?.routines;
  const hintId = `tools-hint-${createUniqueId()}`;

  const tools = createMemo(() => visibleTools(uiMode.advanced()));
  const projects = createMemo(() => botProjects?.state.items ?? []);
  const activeProjects = createMemo(() => projects().filter((project) => project.archivedAt === undefined).length);

  // Rotinas ativas: lidas uma vez ao abrir; sem VPS, o tile fica sem número.
  const [activeRoutines, setActiveRoutines] = createSignal<number | undefined>(undefined);
  onSettled(() => {
    if (routinesApi === undefined) return;
    routinesApi.list().then(
      (items) => setActiveRoutines(items.filter((routine) => routine.state === "active").length),
      () => setActiveRoutines(undefined),
    );
  });

  const count = (id: ToolId): string | undefined => {
    if (id === "routines") {
      const value = activeRoutines();
      return value === undefined ? undefined : i18n.t("tools.routines.count", { count: value });
    }
    if (id === "memory" && activeProjects() > 0) return i18n.t("tools.memory.count", { count: activeProjects() });
    return undefined;
  };

  const onKeyDown = (event: KeyboardEvent & { currentTarget: HTMLButtonElement }) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const grid = event.currentTarget.closest(".tools-grid");
    const tiles = grid === null ? [] : Array.from(grid.querySelectorAll<HTMLButtonElement>(".tool-tile"));
    const index = tiles.indexOf(event.currentTarget);
    const next = gridKeyTarget(event.key, index, tiles.length, columnsOf(tiles));
    if (next === undefined) return;
    event.preventDefault();
    tiles[next]?.focus();
  };

  return (
    <div class="ap-page tools-page">
      <header class="thread-head ap-page-head">
        <Icon name="layout-grid" />
        <div class="who">
          <b>{i18n.t("tools.title")}</b>
          <span class="cap">{i18n.t("tools.subtitle")}</span>
        </div>
        <span class="ap-head-spacer" />
        <UiModeSwitch />
      </header>
      <div class="ap-scroll">
        <div class="ap-col tools-col">
          <p id={hintId} class="cap tools-hint">
            {i18n.t("tools.keyboardHint")}
          </p>
          <ul class="tools-grid" aria-label={i18n.t("tools.gridLabel")} aria-describedby={hintId}>
            <For each={tools()}>
              {(id) => {
                const titleId = `tool-${id}-title-${createUniqueId()}`;
                const descId = `tool-${id}-desc-${createUniqueId()}`;
                return (
                  <li class="tools-item">
                    <button
                      type="button"
                      class="tool-tile"
                      data-tool={id}
                      aria-labelledby={titleId}
                      aria-describedby={descId}
                      onClick={() => props.navigate(toolPath(id, projects()))}
                      onKeyDown={onKeyDown}
                    >
                      <span class="tool-tile-icon" aria-hidden="true">
                        <Icon name={TOOL_ICONS[id]} />
                      </span>
                      <span class="tool-tile-text">
                        <b id={titleId} class="tool-tile-title">
                          {i18n.t(`tools.${id}.title` as TranslationKey)}
                        </b>
                        <span id={descId} class="cap tool-tile-desc">
                          {i18n.t(`tools.${id}.description` as TranslationKey)}
                          <Show when={count(id)}>
                            {(text) => <span class="visually-hidden">{` · ${text()}`}</span>}
                          </Show>
                        </span>
                      </span>
                      <Show when={count(id)}>
                        {(text) => (
                          <span class="tool-tile-count" aria-hidden="true">
                            {text()}
                          </span>
                        )}
                      </Show>
                    </button>
                  </li>
                );
              }}
            </For>
          </ul>
          <SimpleModeHint text={i18n.t("tools.advancedHint")} />
        </div>
      </div>
    </div>
  );
}
