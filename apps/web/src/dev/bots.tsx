/**
 * Dev-only gallery of the bots sidebar and bot creation/edition form states (#/dev/bots),
 * in light and dark themes: vazio, carregando, erro, edicao, nome-repetido, vps-fora,
 * provisionamento-falho. Sample fixture data only (excluded from production build).
 *
 * URL params (after the hash): `theme=light|dark|both` and `state=<name>`.
 */
import { I18nProvider, useI18n } from "@disruptive/i18n";
import { Button } from "@disruptive/ui";
import { type JSX, render } from "@solidjs/web";
import { createMemo, createSignal, For } from "solid-js";
import { BotForm } from "../bots/BotForm.tsx";
import { ConversationView } from "../bots/Conversation.tsx";
import type { BotTemplateId } from "../bots/catalog.ts";
import {
  type Bot,
  type BotRosterStatus,
  type BotVpsConnectionState,
  createBotRosterController,
} from "../lib/bots/index.ts";
import { memoryStore } from "../lib/prefs/storage.ts";
import { createUiMode, UI_MODE_STORAGE_KEY, UiModeProvider } from "../lib/prefs/uiMode.ts";
import { BotsSection } from "../shell/sidebar/BotsSection.tsx";
import { dmCases, galleryConversation } from "./dm.ts";

const SAMPLE_BOTS: readonly Bot[] = [
  {
    id: "00000000-0000-4000-8000-000000000001",
    name: "Tess · QA",
    face: { color: "teal", accessory: "dish" },
    description: "Revisa testes e caça bugs no carrinho",
    instructions: "- Reproduza falhas antes de reportar.\n- Cole o comando exato.",
    brain: { kind: "claude", model: "claude-sonnet-5-5" },
    fallback: { kind: "api", model: "anthropic/claude-haiku-5-5", authorized: true },
    status: "idle",
  },
  {
    id: "00000000-0000-4000-8000-000000000002",
    name: "Maria Fernanda Revisora de Pull Requests",
    face: { color: "coral", accessory: "antenna" },
    description: "Lê PRs e comenta riscos",
    instructions: "",
    // Modelo aposentado de propósito: mostra o aviso de troca para o sucessor (issue #348).
    brain: { kind: "claude", model: "claude-opus-4-1" },
    status: "waiting",
  },
  {
    id: "00000000-0000-4000-8000-000000000003",
    name: "Pesquisa",
    face: { color: "violet", accessory: "twin" },
    description: "Busca e resume fontes",
    instructions: "",
    brain: { kind: "acp", model: "gemini/gemini-2.5-pro" },
    status: "busy",
  },
  {
    id: "00000000-0000-4000-8000-000000000004",
    name: "Deploy",
    face: { color: "sky", accessory: "prop" },
    description: "Sobe e acompanha versões",
    instructions: "",
    brain: { kind: "claude", model: "claude-sonnet-5-5" },
    status: "failed",
  },
  {
    id: "00000000-0000-4000-8000-000000000005",
    name: "Docs",
    face: { color: "slate", accessory: "bulb" },
    description: "Escreve notas de versão",
    instructions: "",
    brain: { kind: "claude", model: "claude-haiku-5-5" },
    status: "stopped",
  },
];

interface GalleryCase {
  readonly name: string;
  readonly title: string;
  readonly sidebarItems: readonly Bot[];
  readonly sidebarStatus: BotRosterStatus;
  readonly connection: BotVpsConnectionState;
  readonly formMode: "create" | "edit";
  readonly editBot?: Bot | undefined;
  readonly firstTime?: boolean | undefined;
  readonly initialTemplateId?: BotTemplateId | undefined;
  readonly initialSubmitting?: boolean | undefined;
  readonly initialNameError?: string | undefined;
  readonly initialFormError?: string | undefined;
  readonly initialProvisionFailedBot?: Bot | undefined;
}

const CASES: readonly GalleryCase[] = [
  {
    name: "vazio",
    title: "Vazio · primeiro bot e 6 templates + Do zero",
    sidebarItems: [],
    sidebarStatus: "ready",
    connection: "connected",
    formMode: "create",
    firstTime: true,
  },
  {
    name: "carregando",
    title: "Carregando · sidebar em esqueleto e envio em andamento",
    sidebarItems: [],
    sidebarStatus: "loading",
    connection: "reconnecting",
    formMode: "create",
    firstTime: false,
    initialTemplateId: "qa",
    initialSubmitting: true,
  },
  {
    name: "erro",
    title: "Erro · falha ao carregar bots na sidebar",
    sidebarItems: [],
    sidebarStatus: "error",
    connection: "connected",
    formMode: "create",
    firstTime: false,
    initialTemplateId: "prReviewer",
  },
  {
    name: "edicao",
    title: "Edição · bot existente, sidebar conectada e reserva por API",
    sidebarItems: SAMPLE_BOTS,
    sidebarStatus: "ready",
    connection: "connected",
    formMode: "edit",
    editBot: SAMPLE_BOTS[0],
  },
  {
    name: "nome-repetido",
    title: "Nome repetido (409) · formulário preservado com erro inline",
    sidebarItems: SAMPLE_BOTS,
    sidebarStatus: "ready",
    connection: "connected",
    formMode: "create",
    firstTime: false,
    initialTemplateId: "qa",
    initialNameError: "Já existe um bot chamado “Tess · QA”. Escolha outro nome.",
  },
  {
    name: "vps-fora",
    title: "VPS fora · status Fora na sidebar e formulário preservado",
    sidebarItems: SAMPLE_BOTS,
    sidebarStatus: "ready",
    connection: "offline",
    formMode: "create",
    firstTime: false,
    initialTemplateId: "deploy",
    initialFormError:
      "A VPS está fora do ar agora. O formulário foi preservado — tente de novo quando a conexão voltar.",
  },
  {
    name: "provisionamento-falho",
    title: "Provisionamento falho · Tentar de novo sem perder configuração",
    sidebarItems: SAMPLE_BOTS,
    sidebarStatus: "ready",
    connection: "connected",
    formMode: "edit",
    editBot: SAMPLE_BOTS[3],
    initialProvisionFailedBot: SAMPLE_BOTS[3],
  },
];

type ThemeMode = "light" | "dark" | "both";

function readParams(): { theme: ThemeMode; state: string | undefined } {
  const query = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const theme = query.get("theme");
  const state = query.get("state") ?? undefined;
  return {
    theme: theme === "light" || theme === "dark" ? theme : "both",
    state:
      state === "dm" || dmCases.some((key) => state === `dm-${key}`) || CASES.some((item) => item.name === state)
        ? state
        : undefined,
  };
}

function CasePreview(props: { readonly item: GalleryCase }): JSX.Element {
  const roster = createBotRosterController({
    api: undefined,
    initialItems: props.item.sidebarItems,
    initialStatus: props.item.sidebarStatus,
    initialConnection: props.item.connection,
  });

  return (
    <section class="bg-case" data-state={props.item.name}>
      <h2 class="bg-case-title">{props.item.title}</h2>
      <div class="bg-frame">
        <aside class="sidebar bg-sidebar">
          <div class="sb-scroll">
            <BotsSection
              roster={roster}
              selectedBotId={props.item.editBot?.id}
              creating={props.item.formMode === "create"}
              onCreate={() => {}}
              onOpenBot={() => {}}
              onEditBot={() => {}}
              onConnectVps={() => {}}
            />
          </div>
        </aside>
        <div class="main bg-main">
          <BotForm
            mode={props.item.formMode}
            bot={props.item.editBot}
            existingBots={props.item.sidebarItems}
            connection={props.item.connection}
            firstTime={props.item.firstTime}
            initialTemplateId={props.item.initialTemplateId}
            initialSubmitting={props.item.initialSubmitting}
            initialNameError={props.item.initialNameError}
            initialFormError={props.item.initialFormError}
            initialProvisionFailedBot={props.item.initialProvisionFailedBot}
            onSubmitCreate={async () => ({ ok: false, error: { code: "conflict" } })}
            onSubmitUpdate={async (_id, _patch) => ({ ok: false, error: { code: "unavailable" } })}
            onRetryProvision={async () => ({
              ok: true,
              data: { ...(props.item.editBot ?? (SAMPLE_BOTS[0] as Bot)), status: "idle" },
            })}
            onOpenDm={() => {}}
            onCancel={() => {}}
          />
        </div>
      </div>
    </section>
  );
}

function BotsGallery(): JSX.Element {
  const i18n = useI18n();
  const params = readParams();
  const [mode, setMode] = createSignal<ThemeMode>(params.theme);
  const themes = createMemo((): readonly ("light" | "dark")[] => {
    const current = mode();
    return current === "both" ? ["light", "dark"] : [current];
  });
  const cases = createMemo(() => CASES.filter((item) => params.state === undefined || item.name === params.state));

  const setTheme = (next: ThemeMode) => {
    setMode(next);
    document.documentElement.dataset.theme = next === "dark" ? "dark" : "light";
    const stateParam = params.state === undefined ? "" : `&state=${encodeURIComponent(params.state)}`;
    history.replaceState(null, "", `#/dev/bots?theme=${next}${stateParam}`);
  };
  document.documentElement.dataset.theme = params.theme === "dark" ? "dark" : "light";

  return (
    <div class="bg-root">
      <header class="bg-top">
        <strong>Bots · sidebar e formulário (tela 03)</strong>
        <span class="muted small">galeria de desenvolvimento · não vai para o build</span>
        <div class="bg-modes">
          <Button size="sm" pressed={mode() === "light"} onClick={() => setTheme("light")} icon="sun">
            Claro
          </Button>
          <Button size="sm" pressed={mode() === "dark"} onClick={() => setTheme("dark")} icon="moon">
            Escuro
          </Button>
          <Button size="sm" pressed={mode() === "both"} onClick={() => setTheme("both")}>
            Lado a lado
          </Button>
        </div>
      </header>
      <div class="bg-columns">
        <For each={themes()}>
          {(theme) => (
            <div class="bg-column theme-scope" data-theme={theme}>
              <For
                each={dmCases.filter((key) => !params.state || params.state === "dm" || params.state === `dm-${key}`)}
              >
                {(key) => (
                  <section class="bg-case">
                    <h2 class="bg-case-title">
                      {i18n.t("bots.dm.gallery")} · {i18n.t(`bots.dm.${key}`)}
                    </h2>
                    <div class="bot-dm-page bg-chat">
                      <ConversationView bot={SAMPLE_BOTS[0] as Bot} chat={galleryConversation(key, i18n)} />
                    </div>
                  </section>
                )}
              </For>
              <For each={cases()}>{(item) => <CasePreview item={item} />}</For>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

export function mount(root: HTMLElement): void {
  const style = document.createElement("style");
  style.textContent = `
    .bg-root { background: var(--color-canvas); color: var(--color-text); min-height: 100vh; }
    .bg-top { display: flex; gap: var(--space-3); align-items: center; padding: var(--space-3) var(--space-4); border-bottom: 1px solid var(--color-divider); position: sticky; top: 0; background: var(--color-canvas); z-index: 3; }
    .bg-modes { display: flex; gap: var(--space-2); margin-left: auto; }
    .bg-columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(640px, 1fr)); }
    .bg-column { background: var(--color-canvas); color: var(--color-text); padding: var(--space-4); border-right: 1px solid var(--color-divider); }
    .bg-chat { height: 580px; border: 1px solid var(--color-divider); border-radius: var(--radius-lg); }
    .bg-case { margin-bottom: var(--space-6); }
    .bg-case-title { font-size: var(--text-small); color: var(--color-text-muted); margin: 0 0 var(--space-2); font-weight: var(--weight-medium); }
    .bg-frame { display: grid; grid-template-columns: 240px minmax(0, 1fr); min-height: 540px; border: 1px solid var(--color-divider); border-radius: var(--radius-lg); overflow: hidden; background: var(--color-canvas); }
    .bg-sidebar { border-right: 1px solid var(--color-divider); background: var(--color-surface); padding: var(--space-2); }
    .bg-main { min-width: 0; max-height: 760px; overflow-y: auto; }
  `;
  document.head.append(style);
  render(
    () => (
      <I18nProvider locale="pt-BR">
        {/* Avançado: a galeria mostra todos os campos do formulário. */}
        <UiModeProvider controller={createUiMode({ store: memoryStore({ [UI_MODE_STORAGE_KEY]: "advanced" }) })}>
          <BotsGallery />
        </UiModeProvider>
      </I18nProvider>
    ),
    root,
  );
}
