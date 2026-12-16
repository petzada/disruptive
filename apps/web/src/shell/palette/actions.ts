/**
 * Regras puras da palette `⌘K` "Procurar ou pedir" (spec M3-08 §3.8.2, tela `design/screens/10-busca.html`):
 * filtros, catálogo de ações rápidas, conversão dos resultados da ADE e da VPS em linhas da lista e o realce
 * do termo por divisão de strings (nunca `innerHTML`).
 *
 * O catálogo é uma lista: uma ação nova entra como mais um item de `PALETTE_ACTIONS`, com ícone, rótulo em
 * `packages/i18n` e o que faz (como "Abrir Ferramentas" e "Alternar modo simples/Avançado", da #255).
 */
import type { AdeSearchHit, AdeSearchKind, BotSearchHit, BotSearchKind } from "@disruptive/contracts";
import type { TranslationKey } from "@disruptive/i18n";
import type { IconName } from "@disruptive/ui";

/** Chips de filtro, na ordem da tela. */
export const paletteFilters = [
  "all",
  "sessions",
  "bots",
  "projects",
  "routines",
  "tasks",
  "messages",
  "files",
] as const;
export type PaletteFilter = (typeof paletteFilters)[number];

/** Seções da lista, na ordem em que aparecem. */
export const paletteGroups = [
  "recent",
  "sessions",
  "projects",
  "bots",
  "routines",
  "tasks",
  "messages",
  "files",
  "actions",
] as const;
export type PaletteGroup = (typeof paletteGroups)[number];

/** O que cada chip pede a cada servidor. Uma lista vazia: aquele servidor não é consultado. */
export function filterKinds(filter: PaletteFilter): {
  readonly ade: readonly AdeSearchKind[];
  readonly vps: readonly BotSearchKind[];
} {
  switch (filter) {
    case "all":
      return {
        ade: ["projects", "threads", "messages", "files"],
        vps: ["bots", "projects", "routines", "tasks", "messages"],
      };
    case "sessions":
      return { ade: ["threads"], vps: [] };
    case "bots":
      return { ade: [], vps: ["bots"] };
    case "projects":
      return { ade: ["projects"], vps: ["projects"] };
    case "routines":
      return { ade: [], vps: ["routines"] };
    case "tasks":
      return { ade: [], vps: ["tasks"] };
    case "messages":
      return { ade: ["messages"], vps: ["messages"] };
    case "files":
      return { ade: ["files"], vps: [] };
  }
}

/** O próximo chip (`Tab`) ou o anterior (`Shift+Tab`), dando a volta. */
export function nextFilter(current: PaletteFilter, backwards: boolean): PaletteFilter {
  const at = paletteFilters.indexOf(current);
  const step = backwards ? paletteFilters.length - 1 : 1;
  return paletteFilters[(at + step) % paletteFilters.length] ?? "all";
}

/** `>` no começo: só ações. Devolve o termo depois do `>`, ou `undefined` fora desse modo. */
export function actionsOnlyTerm(text: string): string | undefined {
  const trimmed = text.trimStart();
  return trimmed.startsWith(">") ? trimmed.slice(1).trim() : undefined;
}

/** O que a palette precisa do app para abrir cada coisa. O Shell liga isto ao roteador e aos stores. */
export interface PaletteEnv {
  readonly navigate: (path: string) => void;
  /** Abre um arquivo do projeto ADE no editor (numa thread do projeto). */
  readonly openFile: (projectId: string, path: string) => void;
  readonly toggleTheme: () => void;
  readonly isDark: () => boolean;
  /** Modo simples/Avançado (spec M3-08 [3.8.3]): só visual. */
  readonly toggleUiMode: () => void;
  readonly isAdvanced: () => boolean;
  /** O projeto ADE das novas sessões e da busca de arquivos. */
  readonly activeProject: () => { readonly id: string; readonly name: string } | undefined;
  /** Bots a quem dá para pedir algo ("Pedir a <bot> sobre…"). */
  readonly bots: () => ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** Sessões recentes da ADE, para a palette sem texto. */
  readonly recentThreads: () => ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly projectName?: string | undefined;
  }>;
}

/** Uma linha da lista: o texto já traduzido e o que acontece com `Enter` ou clique. */
export interface PaletteItem {
  readonly key: string;
  readonly group: PaletteGroup;
  readonly icon: IconName;
  readonly title: string;
  readonly caption?: string | undefined;
  readonly end?: string | undefined;
  readonly shortcut?: string | undefined;
  readonly run: () => void;
}

type Translate = (key: TranslationKey, vars?: Readonly<Record<string, string | number>>) => string;

export interface PaletteAction {
  readonly id: string;
  readonly icon: (env: PaletteEnv) => IconName;
  readonly label: (env: PaletteEnv) => TranslationKey;
  readonly shortcut?: string;
  readonly run: (env: PaletteEnv) => void;
}

/** O caminho de uma nova sessão no projeto ativo (com o texto, quando há, no compositor). */
export function newSessionPath(projectId: string | undefined, prompt?: string): string {
  const base = projectId === undefined ? "/new" : `/new/${encodeURIComponent(projectId)}`;
  return prompt === undefined || prompt === "" ? base : `${base}?prompt=${encodeURIComponent(prompt)}`;
}

/** A DM de um bot (com o projeto e o rascunho, quando há). O rascunho nunca é enviado sozinho. */
export function botDmPath(botId: string, options: { projectId?: string | undefined; draft?: string } = {}): string {
  const params = new URLSearchParams();
  if (options.projectId !== undefined) params.set("project", options.projectId);
  if (options.draft !== undefined && options.draft !== "") params.set("draft", options.draft);
  const query = params.toString();
  return `/bots/${encodeURIComponent(botId)}${query === "" ? "" : `?${query}`}`;
}

/** Ações rápidas (spec M3-08 §Ações rápidas). */
export const PALETTE_ACTIONS: readonly PaletteAction[] = [
  {
    id: "new-session",
    icon: () => "square-rounded-plus",
    label: () => "palette.action.newSession",
    shortcut: "Ctrl N",
    run: (env) => env.navigate(newSessionPath(env.activeProject()?.id)),
  },
  { id: "new-bot", icon: () => "robot", label: () => "palette.action.newBot", run: (env) => env.navigate("/bots/new") },
  {
    id: "new-bot-project",
    icon: () => "folder-plus",
    label: () => "palette.action.newBotProject",
    run: (env) => env.navigate("/bot-projects/new"),
  },
  {
    id: "decisions",
    icon: () => "hand-stop",
    label: () => "palette.action.decisions",
    run: (env) => env.navigate("/decisions"),
  },
  {
    id: "tools",
    icon: () => "layout-grid",
    label: () => "palette.action.tools",
    run: (env) => env.navigate("/tools"),
  },
  {
    id: "routines",
    icon: () => "calendar-time",
    label: () => "palette.action.routines",
    run: (env) => env.navigate("/routines"),
  },
  { id: "board", icon: () => "list-check", label: () => "palette.action.board", run: (env) => env.navigate("/board") },
  {
    id: "vault",
    icon: () => "lock",
    label: () => "palette.action.vault",
    run: (env) => env.navigate("/settings/keys"),
  },
  {
    id: "usage",
    icon: () => "bolt",
    label: () => "palette.action.usage",
    run: (env) => env.navigate("/settings/usage"),
  },
  {
    id: "audit",
    icon: () => "shield-check",
    label: () => "palette.action.audit",
    run: (env) => env.navigate("/settings/audit"),
  },
  {
    id: "settings",
    icon: () => "settings",
    label: () => "palette.action.settings",
    shortcut: "Ctrl ,",
    run: (env) => env.navigate("/settings"),
  },
  {
    id: "theme",
    icon: (env) => (env.isDark() ? "sun" : "moon"),
    label: (env) => (env.isDark() ? "palette.action.themeLight" : "palette.action.themeDark"),
    run: (env) => env.toggleTheme(),
  },
  {
    id: "ui-mode",
    icon: () => "adjustments",
    label: (env) => (env.isAdvanced() ? "palette.action.uiModeSimple" : "palette.action.uiModeAdvanced"),
    run: (env) => env.toggleUiMode(),
  },
];

/** Comparação sem caixa e sem acento, para filtrar ações. */
export function foldText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase();
}

/** As ações do catálogo cujo rótulo contém `term` (todas, com `term` vazio). */
export function actionItems(
  env: PaletteEnv,
  t: Translate,
  term = "",
  actions: readonly PaletteAction[] = PALETTE_ACTIONS,
): PaletteItem[] {
  const folded = foldText(term.trim());
  return actions
    .map((action) => ({ action, title: t(action.label(env)) }))
    .filter((entry) => folded === "" || foldText(entry.title).includes(folded))
    .map(({ action, title }) => ({
      key: `action:${action.id}`,
      group: "actions" as const,
      icon: action.icon(env),
      title,
      shortcut: action.shortcut,
      run: () => action.run(env),
    }));
}

/** Máximo de bots oferecidos em "Pedir a <bot> sobre…". */
export const ASK_BOTS_MAX = 3;

/** A seção final Ações com texto livre: nova sessão sobre o texto e pedir a um bot (sem enviar sozinho). */
export function freeTextActions(env: PaletteEnv, t: Translate, text: string): PaletteItem[] {
  const project = env.activeProject();
  const items: PaletteItem[] = [
    {
      key: "free:new-session",
      group: "actions",
      icon: "square-rounded-plus",
      title: t("palette.free.newSession", { text }),
      caption: project === undefined ? undefined : t("palette.free.inProject", { project: project.name }),
      run: () => env.navigate(newSessionPath(project?.id, text)),
    },
  ];
  for (const bot of env.bots().slice(0, ASK_BOTS_MAX)) {
    items.push({
      key: `free:ask:${bot.id}`,
      group: "actions",
      icon: "message",
      title: t("palette.free.askBot", { bot: bot.name, text }),
      caption: t("palette.free.askBotHint"),
      run: () => env.navigate(botDmPath(bot.id, { draft: text })),
    });
  }
  return items;
}

const ADE_GROUP: Record<AdeSearchKind, PaletteGroup> = {
  projects: "projects",
  threads: "sessions",
  messages: "messages",
  files: "files",
};

const join = (...parts: Array<string | undefined>) => {
  const text = parts.filter((part) => part !== undefined && part !== "").join(" · ");
  return text === "" ? undefined : text;
};

/** Um resultado da ADE como linha da lista, com a rota certa de cada tipo. */
export function adeItem(hit: AdeSearchHit, env: PaletteEnv, t: Translate): PaletteItem {
  const base = { key: `ade:${hit.kind}:${hit.id}`, group: ADE_GROUP[hit.kind] };
  switch (hit.kind) {
    case "projects":
      return {
        ...base,
        icon: "folder",
        title: hit.title,
        caption: hit.subtitle,
        end: t("palette.end.adeProject"),
        run: () => env.navigate(newSessionPath(hit.id)),
      };
    case "threads":
      return {
        ...base,
        icon: "message",
        title: hit.title,
        caption: join(hit.subtitle, hit.snippet),
        run: () => env.navigate(`/thread/${encodeURIComponent(hit.id)}`),
      };
    case "messages":
      return {
        ...base,
        icon: "message",
        title: hit.snippet ?? hit.title,
        caption: hit.snippet === undefined ? hit.subtitle : join(hit.title, hit.subtitle),
        run: () => env.navigate(`/thread/${encodeURIComponent(hit.threadId ?? hit.id)}`),
      };
    case "files":
      return {
        ...base,
        icon: "file-code",
        title: hit.title,
        caption: hit.subtitle ?? hit.path,
        run: () => {
          const projectId = hit.projectId ?? env.activeProject()?.id;
          if (projectId !== undefined) env.openFile(projectId, hit.path ?? hit.id);
        },
      };
  }
}

/** Um resultado da VPS como linha da lista, com a rota certa de cada tipo. */
export function vpsItem(hit: BotSearchHit, env: PaletteEnv, t: Translate): PaletteItem {
  const base = { key: `vps:${hit.kind}:${hit.id}`, group: hit.kind as PaletteGroup };
  switch (hit.kind) {
    case "bots":
      return {
        ...base,
        icon: "robot",
        title: hit.title,
        caption: hit.subtitle,
        end: t("palette.end.bot"),
        run: () => env.navigate(botDmPath(hit.id)),
      };
    case "projects":
      return {
        ...base,
        icon: "folder",
        title: hit.title,
        caption: hit.subtitle,
        end: t("palette.end.botProject"),
        run: () => env.navigate(`/bot-projects/${encodeURIComponent(hit.id)}`),
      };
    case "routines":
      return {
        ...base,
        icon: "calendar-time",
        title: hit.title,
        caption: join(hit.subtitle, hit.snippet),
        end: t("palette.end.routine"),
        run: () => env.navigate("/routines"),
      };
    case "tasks":
      return {
        ...base,
        icon: "list-check",
        title: hit.title,
        caption: join(hit.subtitle, hit.snippet),
        end: t("palette.end.task"),
        run: () =>
          env.navigate(
            hit.projectId === undefined ? "/board" : `/bot-projects/${encodeURIComponent(hit.projectId)}/board`,
          ),
      };
    case "messages":
      return {
        ...base,
        icon: "message",
        title: hit.snippet ?? hit.title,
        caption: hit.snippet === undefined ? hit.subtitle : join(hit.title, hit.subtitle),
        run: () =>
          env.navigate(hit.botId === undefined ? "/decisions" : botDmPath(hit.botId, { projectId: hit.projectId })),
      };
  }
}

/** Uma parte do texto: com `match`, é o termo buscado (vira `<mark>`). */
export interface TextPart {
  readonly text: string;
  readonly match: boolean;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Divide `text` nas ocorrências de `term` (sem caixa). Só strings: o componente põe cada parte como texto,
 * então `<script>` ou `<img onerror>` num trecho aparecem como texto, nunca viram HTML.
 */
export function highlightParts(text: string, term: string): TextPart[] {
  const needle = term.trim();
  if (needle === "" || text === "") return [{ text, match: false }];
  const pattern = new RegExp(escapeRegExp(needle), "giu");
  const parts: TextPart[] = [];
  let last = 0;
  for (const found of text.matchAll(pattern)) {
    const at = found.index ?? 0;
    if (found[0] === "") break;
    if (at > last) parts.push({ text: text.slice(last, at), match: false });
    parts.push({ text: found[0], match: true });
    last = at + found[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), match: false });
  return parts.length === 0 ? [{ text, match: false }] : parts;
}

/** Agrupa as linhas nas seções, na ordem de `paletteGroups`, sem seções vazias. */
export function groupItems(
  items: readonly PaletteItem[],
): Array<{ readonly group: PaletteGroup; readonly items: PaletteItem[] }> {
  return paletteGroups
    .map((group) => ({ group, items: items.filter((item) => item.group === group) }))
    .filter((section) => section.items.length > 0);
}
