/**
 * Palette global `Ctrl+K` / `⌘K` "Procurar ou pedir" (spec M3-08 §3.8.2, tela `design/screens/10-busca.html`).
 *
 * Diálogo modal com uma caixa `combobox` e a lista `listbox` (`aria-activedescendant`): o foco fica sempre na
 * caixa, `↑`/`↓` andam, `Enter` abre ou faz, `Tab`/`Shift+Tab` trocam o filtro, `>` no começo mostra só ações
 * e `Esc` fecha devolvendo o foco a quem o tinha. O termo aparece realçado por divisão de strings: os trechos
 * dos servidores são texto puro e nunca viram HTML.
 */
import type { Thread } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, Kbd, Spinner } from "@disruptive/ui";
import { useLocation, useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
  useContext,
} from "solid-js";

import { useAde } from "../../lib/ade/context.ts";
import { useBotRoster } from "../../lib/bots/roster.ts";
import { useBotSearch } from "../../lib/bots/search.ts";
import { useBots } from "../../lib/bots/store.ts";
import { threadIdOfPath } from "../../lib/context/state.ts";
import { fileUrl } from "../../lib/files/hub.ts";
import { usePrefs } from "../../lib/prefs/context.ts";
import { useUiMode } from "../../lib/prefs/uiMode.ts";
import { useProjects } from "../../lib/projects/store.ts";
import {
  actionItems,
  actionsOnlyTerm,
  adeItem,
  freeTextActions,
  groupItems,
  highlightParts,
  newSessionPath,
  nextFilter,
  type PaletteEnv,
  type PaletteFilter,
  type PaletteItem,
  paletteFilters,
  vpsItem,
} from "./actions.ts";
import { createGlobalSearch, type GlobalSearchSources, type VpsLink } from "./useGlobalSearch.ts";

/** Sessões recentes na palette sem texto. */
export const RECENT_MAX = 5;

/** Quem abre a palette (o botão "Buscar" da sidebar). */
export const PaletteContext = createContext<{ readonly open: () => void } | null>(null);

export function usePalette(): { readonly open: () => void } | undefined {
  try {
    return useContext(PaletteContext) ?? undefined;
  } catch {
    return undefined;
  }
}

/** `Ctrl+K` (e `⌘K` no macOS), sem Alt nem Shift. */
export function isPaletteShortcut(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k";
}

/** Escuta `Ctrl+K`/`⌘K` na janela enquanto o dono viver (de qualquer tela, inclusive com foco num campo). */
export function usePaletteShortcut(open: () => void): void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !isPaletteShortcut(event)) return;
    event.preventDefault();
    open();
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));
}

/** O texto com o termo em `<mark>`, sempre como nós de texto. */
function Highlighted(props: { readonly text: string; readonly term: string }): JSX.Element {
  const parts = createMemo(() => highlightParts(props.text, props.term));
  return (
    <For each={parts()}>
      {(part) => (
        <Show when={part.match} fallback={part.text}>
          <mark>{part.text}</mark>
        </Show>
      )}
    </For>
  );
}

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly env: PaletteEnv;
  readonly sources: GlobalSearchSources;
}

export function CommandPalette(props: CommandPaletteProps): JSX.Element {
  const i18n = useI18n();
  const t = (key: TranslationKey, vars?: Readonly<Record<string, string | number>>) => i18n.t(key, vars);
  const search = createGlobalSearch(props.sources);
  onCleanup(search.dispose);

  const baseId = `pal-${createUniqueId()}`;
  const listId = `${baseId}-list`;
  const [text, setText] = createSignal("");
  const [filter, setFilterSignal] = createSignal<PaletteFilter>("all");
  let chip: PaletteFilter = "all";
  const setFilter = (next: PaletteFilter) => {
    chip = next;
    setFilterSignal(next);
  };
  const [active, setActiveSignal] = createSignal(0);
  // Mirror of `active` for keys pressed before the next flush (Solid 2 commits signals on flush).
  let cursor = 0;
  const setActive = (index: number) => {
    cursor = index;
    setActiveSignal(index);
  };
  let input: HTMLInputElement | undefined;
  let dialog: HTMLDivElement | undefined;
  let returnTo: HTMLElement | undefined;

  const actionsTerm = createMemo(() => actionsOnlyTerm(text()));
  const query = createMemo(() => text().trim());
  /** O termo realçado: o texto da busca, ou o que vem depois do `>`. */
  const term = createMemo(() => actionsTerm() ?? query());

  const items = createMemo((): PaletteItem[] => {
    const only = actionsTerm();
    if (only !== undefined) return actionItems(props.env, t, only);
    const current = query();
    if (current === "") {
      const recent = props.env
        .recentThreads()
        .slice(0, RECENT_MAX)
        .map(
          (thread): PaletteItem => ({
            key: `recent:${thread.id}`,
            group: "recent",
            icon: "message",
            title: thread.title,
            caption: thread.projectName,
            run: () => props.env.navigate(`/thread/${encodeURIComponent(thread.id)}`),
          }),
        );
      return [...recent, ...actionItems(props.env, t)];
    }
    const found = [
      ...search.state.ade.map((hit) => adeItem(hit, props.env, t)),
      ...search.state.vps.map((hit) => vpsItem(hit, props.env, t)),
    ];
    return [...found, ...freeTextActions(props.env, t, current)];
  });
  const resultCount = createMemo(() => items().filter((item) => item.group !== "actions").length);
  const sections = createMemo(() => {
    let index = 0;
    return groupItems(items()).map((section) => ({
      group: section.group,
      items: section.items.map((item) => ({ item, index: index++ })),
    }));
  });
  const activeIndex = createMemo(() => Math.min(active(), Math.max(0, items().length - 1)));
  const optionId = (index: number) => `${baseId}-opt-${index}`;
  const activeId = createMemo(() => (items().length === 0 ? undefined : optionId(activeIndex())));
  const noResults = createMemo(
    () => actionsTerm() === undefined && query() !== "" && !search.state.pending && resultCount() === 0,
  );

  /** Signals only commit on the next flush (Solid 2): the new text and filter come as arguments. */
  const runSearch = (value: string, chosen: PaletteFilter) => {
    setActive(0);
    if (actionsOnlyTerm(value) !== undefined) search.reset();
    else search.search(value, chosen);
  };

  const close = () => props.onClose();

  // Abrir: guarda quem tinha o foco e começa do zero. Fechar: devolve o foco (o mundo de fora é o DOM).
  createEffect(
    () => props.open,
    (open) => {
      if (open) {
        const focused = document.activeElement;
        if (returnTo === undefined && focused instanceof HTMLElement && dialog?.contains(focused) !== true) {
          returnTo = focused;
        }
        setText("");
        setFilter("all");
        setActive(0);
        search.reset();
        return;
      }
      search.reset();
      const target = returnTo;
      returnTo = undefined;
      if (target?.isConnected === true) target.focus({ preventScroll: true });
    },
  );

  // O item ativo sempre à vista.
  createEffect(
    () => activeId(),
    (id) => {
      if (id === undefined) return;
      const element = document.getElementById(id);
      if (typeof element?.scrollIntoView === "function") element.scrollIntoView({ block: "nearest" });
    },
  );

  const runItem = (item: PaletteItem | undefined) => {
    if (item === undefined) return;
    close();
    item.run();
  };

  const pickFilter = (next: PaletteFilter) => {
    setFilter(next);
    runSearch(input?.value ?? text(), next);
    input?.focus();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    const count = items().length;
    const at = Math.min(cursor, Math.max(0, count - 1));
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (count > 0) setActive((at + 1) % count);
        return;
      case "ArrowUp":
        event.preventDefault();
        if (count > 0) setActive((at - 1 + count) % count);
        return;
      case "Home":
        if (count > 0 && event.ctrlKey) {
          event.preventDefault();
          setActive(0);
        }
        return;
      case "End":
        if (count > 0 && event.ctrlKey) {
          event.preventDefault();
          setActive(count - 1);
        }
        return;
      case "Enter":
        event.preventDefault();
        runItem(items()[at]);
        return;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      case "Tab":
        // O foco fica na caixa (diálogo modal): Tab troca o filtro.
        event.preventDefault();
        if (actionsOnlyTerm(input?.value ?? text()) === undefined) pickFilter(nextFilter(chip, event.shiftKey));
        return;
    }
  };

  const vpsNotice = createMemo(() => search.vpsNotice());

  return (
    <Show when={props.open}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: clicking the scrim closes; Esc is the keyboard path. */}
      <div
        class="scrim top pal-scrim"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) close();
        }}
      >
        <div
          ref={(element) => (dialog = element)}
          class="palette"
          role="dialog"
          aria-modal="true"
          aria-label={t("palette.title")}
          onFocusOut={(event) => {
            const next = event.relatedTarget;
            if (!(next instanceof Node) || dialog?.contains(next) !== true) {
              queueMicrotask(() => {
                if (props.open) input?.focus();
              });
            }
          }}
        >
          <div class="pal-input">
            <Icon name="search" />
            <input
              ref={(element) => {
                input = element;
                // Who had the focus before the palette took it (given back on close).
                const focused = document.activeElement;
                if (focused instanceof HTMLElement && focused !== element) returnTo = focused;
                queueMicrotask(() => element.focus());
              }}
              class="pal-q"
              type="text"
              role="combobox"
              autocomplete="off"
              spellcheck={false}
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={activeId()}
              aria-label={t("palette.title")}
              aria-describedby={`${baseId}-foot`}
              placeholder={t("palette.placeholder")}
              maxlength={240}
              value={text()}
              onInput={(event) => {
                const value = event.currentTarget.value;
                setText(value);
                runSearch(value, chip);
              }}
              onKeyDown={onKeyDown}
            />
            <Kbd>Esc</Kbd>
          </div>

          <Show when={actionsTerm() === undefined}>
            <fieldset class="pal-filters">
              <legend class="visually-hidden">{t("palette.filtersLabel")}</legend>
              <For each={paletteFilters} keyed={false}>
                {(value) => (
                  <button
                    type="button"
                    tabindex={-1}
                    class={["chip", "pal-chip", { selected: filter() === value() }]}
                    aria-pressed={filter() === value() ? "true" : "false"}
                    data-filter={value()}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => pickFilter(value())}
                  >
                    {t(`palette.filter.${value()}` as TranslationKey)}
                  </button>
                )}
              </For>
            </fieldset>
          </Show>

          <div class="pal-body" id={listId} role="listbox" aria-label={t("palette.results")}>
            <Show when={noResults()}>
              <div class="pal-empty">
                <b>{t("palette.empty.title", { query: query() })}</b>
                {t("palette.empty.text")}
              </div>
            </Show>
            <Show when={actionsTerm() !== undefined && items().length === 0}>
              <div class="pal-empty">
                <b>{t("palette.empty.actions", { query: actionsTerm() ?? "" })}</b>
              </div>
            </Show>
            <Show when={search.state.pending && resultCount() === 0 && query() !== "" && actionsTerm() === undefined}>
              <div class="pal-group pal-searching" role="presentation">
                <Spinner />
                {t("palette.searching")}
              </div>
            </Show>
            <For each={sections()} keyed={(section) => section.group}>
              {(section) => (
                // biome-ignore lint/a11y/useSemanticElements: an ARIA group of options inside the listbox (no fieldset there).
                <div role="group" aria-labelledby={`${baseId}-g-${section().group}`}>
                  <div class="pal-group" id={`${baseId}-g-${section().group}`} role="presentation">
                    {t(`palette.group.${section().group}` as TranslationKey)}
                    <Show
                      when={(section().group === "messages" || section().group === "sessions") && search.state.pending}
                    >
                      <Spinner />
                    </Show>
                  </div>
                  <For each={section().items} keyed={(entry) => entry.item.key}>
                    {(entry) => (
                      // biome-ignore lint/a11y/useKeyWithClickEvents: the combobox input handles the keyboard (aria-activedescendant).
                      <div
                        id={optionId(entry().index)}
                        tabindex={-1}
                        class={["pal-item", { selected: entry().index === activeIndex() }]}
                        role="option"
                        aria-selected={entry().index === activeIndex() ? "true" : "false"}
                        data-key={entry().item.key}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseMove={() => setActive(entry().index)}
                        onClick={() => runItem(entry().item)}
                      >
                        <Icon name={entry().item.icon} />
                        <span class="t">
                          <span class="pal-title">
                            <Highlighted text={entry().item.title} term={term()} />
                          </span>
                          <Show when={entry().item.caption}>
                            {(caption) => (
                              <span class="cap">
                                <Highlighted text={caption()} term={term()} />
                              </span>
                            )}
                          </Show>
                        </span>
                        <span class="end">
                          <Show when={entry().item.shortcut} fallback={entry().item.end}>
                            {(shortcut) => <Kbd>{shortcut()}</Kbd>}
                          </Show>
                        </span>
                        <Kbd class="enter" aria-hidden="true">
                          ↵
                        </Kbd>
                      </div>
                    )}
                  </For>
                </div>
              )}
            </For>
          </div>

          <div class="pal-foot" id={`${baseId}-foot`}>
            <Show
              when={actionsTerm() === undefined}
              fallback={
                <>
                  <span>
                    <Kbd>↵</Kbd> {t("palette.foot.do")}
                  </span>
                  <span>
                    {t("palette.foot.actionsMode")} <Kbd>&gt;</Kbd>
                  </span>
                </>
              }
            >
              <span>
                <Kbd>↑</Kbd> <Kbd>↓</Kbd> {t("palette.foot.move")}
              </span>
              <span>
                <Kbd>↵</Kbd> {t("palette.foot.open")}
              </span>
              <span>
                <Kbd>Tab</Kbd> {t("palette.foot.filter")}
              </span>
              <span>
                <Kbd>&gt;</Kbd> {t("palette.foot.actionsOnly")}
              </span>
              <span class="pal-foot-spacer" />
              <Show when={search.state.adeFailed}>
                <span class="pal-notice" data-notice="ade">
                  <Icon name="alert-circle" />
                  {t("palette.adeFailed")}
                </span>
              </Show>
              <Show when={vpsNotice()} fallback={<span>{t("palette.foot.scope")}</span>}>
                {(notice) => (
                  <span class="pal-notice" data-notice={notice()}>
                    <Icon name="plug-x" />
                    {t(notice() === "unpaired" ? "palette.vpsUnpaired" : "palette.vpsOffline")}
                  </span>
                )}
              </Show>
            </Show>
          </div>
          <div class="visually-hidden" role="status" aria-live="polite">
            <Show when={query() !== "" && !search.state.pending}>{t("palette.status", { count: resultCount() })}</Show>
          </div>
        </div>
      </div>
    </Show>
  );
}

/** O estado do link com a VPS como a busca precisa: `online`, `offline` ou `unpaired`. */
function useVpsLink(): () => VpsLink {
  const bots = useBots();
  return () => {
    if (bots === undefined || bots.state.status !== "paired") return "unpaired";
    return bots.state.link.state === "online" ? "online" : "offline";
  };
}

/**
 * A palette ligada ao app: roteador, ADE, VPS, bots, projetos e preferências. Mora no Shell, acima das rotas,
 * e escuta `Ctrl+K`/`⌘K` em qualquer tela.
 */
export function PaletteProvider(props: { readonly children?: JSX.Element }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  usePaletteShortcut(() => setOpen(true));

  const navigate = useNavigate();
  const location = useLocation();
  const ade = useAde();
  const projects = useProjects();
  const prefs = usePrefs();
  const uiMode = useUiMode();
  const roster = useBotRoster();
  const botSearch = useBotSearch();
  const vpsLink = useVpsLink();

  const allThreads = (): Thread[] => Object.values(projects.state.threads).flat();
  const activeProject = createMemo(() => {
    const threadId = threadIdOfPath(location.pathname);
    const fromThread =
      threadId === undefined ? undefined : allThreads().find((thread) => thread.id === threadId)?.projectId;
    const fromNew = /^\/new\/([^/?]+)/.exec(location.pathname)?.[1];
    const id = fromThread ?? (fromNew === undefined ? undefined : decodeURIComponent(fromNew));
    const project = (id === undefined ? undefined : projects.state.projects[id]) ?? projects.ordered()[0];
    return project === undefined ? undefined : { id: project.id, name: project.name };
  });

  const env: PaletteEnv = {
    navigate: (path) => navigate(path),
    openFile: (projectId, path) => {
      const open = threadIdOfPath(location.pathname);
      const threads = projects
        .threadsOf(projectId)
        .filter((thread) => thread.archivedAt === undefined)
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const thread = threads.find((item) => item.id === open) ?? threads[0];
      navigate(thread === undefined ? newSessionPath(projectId) : fileUrl({ threadId: thread.id, path }));
    },
    toggleTheme: () => prefs.setTheme(prefs.appliedTheme() === "dark" ? "light" : "dark"),
    isDark: () => prefs.appliedTheme() === "dark",
    toggleUiMode: () => uiMode.toggle(),
    isAdvanced: () => uiMode.advanced(),
    activeProject,
    bots: () => (roster?.state.items ?? []).filter((bot) => bot.status !== "failed"),
    recentThreads: () =>
      allThreads()
        .filter((thread) => thread.archivedAt === undefined)
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, RECENT_MAX)
        .map((thread) => ({
          id: thread.id,
          title: thread.title,
          projectName: projects.state.projects[thread.projectId]?.name,
        })),
  };

  const sources: GlobalSearchSources = {
    ade:
      ade.client === undefined
        ? undefined
        : async (request) => {
            const client = ade.client;
            if (client === undefined) return [];
            const result = await client.run((rpc) =>
              rpc["search.query"]({
                query: request.query,
                kinds: [...request.kinds],
                limit: request.limit,
                ...(request.activeProjectId === undefined ? {} : { activeProjectId: request.activeProjectId }),
              }),
            );
            return result.items;
          },
    vps:
      botSearch === undefined
        ? undefined
        : (request) => botSearch({ query: request.query, kinds: request.kinds, limit: request.limit }),
    vpsLink,
    activeProjectId: () => activeProject()?.id,
  };

  return (
    <PaletteContext value={{ open: () => setOpen(true) }}>
      {props.children}
      <CommandPalette open={open()} onClose={() => setOpen(false)} env={env} sources={sources} />
    </PaletteContext>
  );
}
