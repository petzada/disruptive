/**
 * Dev-only gallery of the packages/ui pieces (#/dev/gallery), in both themes side by side.
 * Sample text here is fixture data, like the copy in design/guide-*.html: it never ships (the
 * gallery is excluded from the build), so it doesn't go through packages/i18n. Accessible names of
 * the pieces do, through the `ui.*` keys.
 *
 * URL params (after the hash): `theme=light|dark|both` and `open=menu|dialog|select|toast|tooltip`
 * to open an overlay on load, for screenshots.
 */
import { I18nProvider, useI18n } from "@disruptive/i18n";
import {
  Avatar,
  Badge,
  type BotColor,
  Button,
  Checkbox,
  createToaster,
  Dialog,
  IconButton,
  Input,
  Kbd,
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  type Presence,
  ScrollArea,
  Select,
  type SelectOption,
  Spinner,
  SplitPane,
  Switch,
  TabPanel,
  Tabs,
  Textarea,
  Toast,
  Toaster,
  type ToastState,
} from "@disruptive/ui";
import { type JSX, render } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";
import "./gallery.css";

type ThemeMode = "light" | "dark" | "both";
type Overlay = "menu" | "dialog" | "select" | "toast" | "tooltip";

function readParams(): { theme: ThemeMode; open: Overlay | undefined } {
  const query = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const theme = query.get("theme");
  const open = query.get("open");
  return {
    theme: theme === "light" || theme === "dark" ? theme : "both",
    open:
      open === "menu" || open === "dialog" || open === "select" || open === "toast" || open === "tooltip"
        ? open
        : undefined,
  };
}

const BOT_COLORS: readonly BotColor[] = ["coral", "amber", "lime", "teal", "sky", "violet", "magenta", "slate"];
const PRESENCES: readonly { presence: Presence; label: string }[] = [
  { presence: "free", label: "livre" },
  { presence: "working", label: "trabalhando" },
  { presence: "wait", label: "esperando você" },
  { presence: "off", label: "desligado" },
  { presence: "err", label: "com erro" },
];

const MODELS: readonly SelectOption[] = [
  { value: "opus", label: "Opus 4.1", icon: "sparkles", detail: "mais capaz" },
  { value: "sonnet", label: "Sonnet 4.5", icon: "sparkles", detail: "padrão" },
  { value: "haiku", label: "Haiku 4.5", icon: "bolt", detail: "mais rápido" },
  { value: "old", label: "Claude 2", disabled: true, detail: "aposentado" },
];

const FILES = [
  "apps/web/src/main.tsx",
  "apps/web/src/dev/gallery.tsx",
  "packages/ui/src/button/Button.tsx",
  "packages/ui/src/dialog/Dialog.tsx",
  "packages/ui/src/split-pane/SplitPane.tsx",
  "packages/ui/src/toast/toaster.ts",
  "packages/tokens/tokens.css",
  "packages/i18n/pt-BR.json",
  "docs/specs/m0/fundacao.md",
  "design/components.css",
  "DESIGN.md",
  "CLAUDE.md",
];

function staticToast(id: number, partial: Partial<ToastState>): ToastState {
  return {
    id,
    message: "",
    action: undefined,
    secondary: undefined,
    tone: "neutral",
    dismissible: false,
    remaining: Number.POSITIVE_INFINITY,
    paused: true,
    busy: false,
    leaving: false,
    ...partial,
  };
}

function Section(props: { title: string; guide: string; children: JSX.Element }): JSX.Element {
  return (
    <section class="g-section">
      <header class="g-head">
        <h2>{props.title}</h2>
        <span class="cap mono">{props.guide}</span>
      </header>
      {props.children}
    </section>
  );
}

function Row(props: { label?: string; children: JSX.Element }): JSX.Element {
  return (
    <div class="g-row">
      <Show when={props.label}>{(label) => <span class="g-label cap">{label()}</span>}</Show>
      <div class="g-items">{props.children}</div>
    </div>
  );
}

/** Every piece once, inside one theme scope. `primary` gets the overlays opened from the URL. */
function Board(props: { primary: boolean; open: Overlay | undefined }): JSX.Element {
  const i18n = useI18n();
  const startOpen = (overlay: Overlay): boolean => props.primary && props.open === overlay;

  const [approve, setApprove] = createSignal(false);
  const [pressed, setPressed] = createSignal(true);
  const [model, setModel] = createSignal<string | undefined>("sonnet");
  const [tests, setTests] = createSignal(true);
  const [notify, setNotify] = createSignal(false);
  const [terms, setTerms] = createSignal(true);
  const [wrap, setWrap] = createSignal(true);
  const [tab, setTab] = createSignal("diff");
  const [dialogOpen, setDialogOpen] = createSignal(startOpen("dialog"));
  const [deleting, setDeleting] = createSignal(false);
  const [menuOpen, setMenuOpen] = createSignal(startOpen("menu"));
  const toaster = createToaster();

  const confirmDelete = (): void => {
    setDeleting(true);
    setTimeout(() => {
      setDeleting(false);
      setDialogOpen(false);
      toaster.show({
        message: "Tess · QA apagado",
        action: { label: "Desfazer", onAction: () => new Promise((resolve) => setTimeout(resolve, 600)) },
      });
    }, 1200);
  };

  const showUndo = (): void => {
    toaster.show({ message: "3 arquivos descartados", action: { label: "Desfazer", onAction: () => undefined } });
  };
  const showPlain = (): void => {
    toaster.show({ message: "Caminho copiado" });
  };
  const showFailed = (): void => {
    toaster.show({
      message: "Não deu para desfazer: o arquivo mudou",
      tone: "danger",
      secondary: { label: "Ver log", onAction: () => undefined },
    });
  };

  const counter = createMemo(() => (approve() ? "Aprovado" : "Aprovar"));

  return (
    <div class="g-board">
      <Section title="Botões" guide="guide-botoes.html">
        <Row label="32px">
          <Button variant="primary" shortcut="Ctrl ↵" onClick={() => setApprove((value) => !value)}>
            {counter()}
          </Button>
          <Button>Perguntar antes</Button>
          <Button variant="ghost">Ignorar</Button>
          <Button icon="git-branch">Nova branch</Button>
          <Button destructive>Apagar bot…</Button>
          <IconButton icon="paperclip" label="Anexar arquivo" />
          <IconButton icon="settings" label="Ajustes" variant="secondary" />
        </Row>
        <Row label="28px">
          <Button variant="primary" size="sm">
            Enviar
          </Button>
          <Button size="sm">Copiar</Button>
          <Button variant="ghost" size="sm">
            Cancelar
          </Button>
          <Button size="sm" pressed={pressed()} onClick={() => setPressed((value) => !value)}>
            Quebrar linhas
          </Button>
          <IconButton icon="copy" label="Copiar" size="sm" />
          <IconButton icon="x" label={i18n.t("ui.close")} size="sm" variant="secondary" />
        </Row>
        <Row label="Estados">
          <Button variant="primary" loading>
            Aprovando
          </Button>
          <Button loading>Salvando</Button>
          <Button variant="primary" disabled>
            Aprovar
          </Button>
          <Button disabled>Negar</Button>
          <Button variant="danger">Apagar bot</Button>
        </Row>
      </Section>

      <Section title="Campos" guide="guide-campo.html">
        <div class="g-grid">
          <Input label="Nome do bot" placeholder="Tess · QA" help="Aparece na conversa e no painel." />
          <Input
            label="Pasta do projeto"
            mono
            value={"C:\\Users\\voce\\code\\disruptive"}
            trailing={<Button>Trocar</Button>}
          />
          <Input label="Branch" mono value="feat ui base" error="Use só letras, números, / e -." />
          <Input label="Porta" value="5173" warning="Outra coisa já usa essa porta." />
          <Input
            label="Descrição"
            optional={i18n.t("ui.field.optional")}
            maxlength={80}
            showCount
            value="Revisa as PRs do front"
          />
          <Input label="Token" disabled value="guardado no cofre" />
        </div>
        <Textarea
          label="Instruções"
          optional={i18n.t("ui.field.optional")}
          placeholder="O que esse bot deve fazer?"
          maxlength={2000}
          showCount
        />
      </Section>

      <Section title="Seleção" guide="guide-campo.html">
        <div class="g-grid">
          <Select
            label="Modelo"
            options={MODELS}
            value={model()}
            onChange={setModel}
            help="Vale para as próximas mensagens."
          />
          <Select label="Agente" options={MODELS} placeholder={i18n.t("ui.select.placeholder")} />
          <Select label="Modelo do bot" options={MODELS} defaultValue="opus" warning="Custa mais por mensagem." />
        </div>
      </Section>

      <Section title="Caixa e chave" guide="sem guia: feitas a partir dos tokens">
        <div class="g-grid">
          <div class="g-stack">
            <Checkbox label="Incluir arquivos não rastreados" checked={terms()} onChange={setTerms} />
            <Checkbox label="Todos os testes" indeterminate />
            <Checkbox label="Assinar commits" description="Usa a chave GPG configurada no git." />
            <Checkbox label="Sem permissão" disabled />
            <Checkbox label="Sempre" disabled checked />
          </div>
          <div class="g-stack">
            <Switch label="Rodar testes antes do commit" checked={tests()} onChange={setTests} />
            <Switch
              label="Avisar quando terminar"
              description="Notificação do sistema, só com a janela em segundo plano."
              checked={notify()}
              onChange={setNotify}
            />
            <Switch label="Quebrar linhas longas" checked={wrap()} onChange={setWrap} />
            <Switch label="Modo offline" disabled />
            <Switch label="Gerenciado pela organização" disabled checked />
          </div>
        </div>
      </Section>

      <Section title="Dica e atalho" guide="guide-botoes.html">
        <Row>
          <IconButton icon="paperclip" label="Anexar arquivo" tooltipOpen={startOpen("tooltip") ? true : undefined} />
          <span class="muted small">
            Paleta de comandos <Kbd>Ctrl</Kbd> <Kbd>K</Kbd>
          </span>
          <span class="muted small">
            Enviar <Kbd>Ctrl ↵</Kbd>
          </span>
        </Row>
      </Section>

      <Section title="Menu" guide="guide-navegacao.html">
        <Row>
          <Menu open={menuOpen()} onOpenChange={setMenuOpen}>
            <MenuTrigger icon="dots">Ações</MenuTrigger>
            <MenuContent>
              <MenuGroup label="Thread">
                <MenuItem icon="pencil" shortcut="F2">
                  Renomear
                </MenuItem>
                <MenuItem icon="copy">Duplicar</MenuItem>
                <MenuItem icon="archive" detail="3 dias">
                  Arquivar
                </MenuItem>
                <MenuItem icon="lock" disabled>
                  Bloquear
                </MenuItem>
              </MenuGroup>
              <MenuSeparator />
              <MenuCheckboxItem checked={wrap()} onChange={setWrap}>
                Quebrar linhas
              </MenuCheckboxItem>
              <MenuSeparator />
              <MenuItem icon="trash" destructive>
                Apagar thread…
              </MenuItem>
            </MenuContent>
          </Menu>
        </Row>
      </Section>

      <Section title="Diálogo" guide="guide-dialogo.html">
        <Row>
          <Button destructive icon="trash" onClick={() => setDialogOpen(true)}>
            Apagar bot…
          </Button>
        </Row>
        <Dialog
          open={dialogOpen()}
          onOpenChange={setDialogOpen}
          dismissible={!deleting()}
          title="Apagar a Tess · QA?"
          description="O container e a memória dela somem. As conversas ficam no histórico."
          actions={
            <>
              <Button disabled={deleting()} onClick={() => setDialogOpen(false)}>
                Continuar com ela
              </Button>
              <Button variant="danger" loading={deleting()} onClick={confirmDelete}>
                Apagar bot
              </Button>
            </>
          }
        />
      </Section>

      <Section title="Abas" guide="guide-abas.html">
        <div class="g-panel">
          <Tabs
            aria-label="Painel direito"
            value={tab()}
            onChange={setTab}
            items={[
              { value: "diff", label: "Diff", icon: "file-diff", count: 6 },
              { value: "files", label: "Arquivos", icon: "folder", count: 0 },
              { value: "terminal", label: "Terminal", icon: "terminal-2" },
              { value: "browser", label: "Browser", icon: "world", disabled: true },
            ]}
          >
            <TabPanel value="diff">
              <p class="g-pad muted small">6 arquivos mudaram nesta thread.</p>
            </TabPanel>
            <TabPanel value="files">
              <p class="g-pad muted small">Nada novo nos arquivos.</p>
            </TabPanel>
            <TabPanel value="terminal">
              <p class="g-pad mono small">$ bun run check</p>
            </TabPanel>
            <TabPanel value="browser">
              <p class="g-pad muted small">Sem preview rodando.</p>
            </TabPanel>
          </Tabs>
        </div>
      </Section>

      <Section title="Selos" guide="guide-painel.html">
        <Row>
          <Badge>12 linhas</Badge>
          <Badge tone="success">novo</Badge>
          <Badge tone="danger">apagado</Badge>
          <Badge tone="warn">conflito</Badge>
        </Row>
      </Section>

      <Section title="Avatar e presença" guide="guide-avatar.html">
        <Row label="Tamanhos">
          <Avatar size="sm" label="Você" initials="M" />
          <Avatar label="Você" initials="M" />
          <Avatar size="lg" label="Você" initials="M" />
          <Avatar size="sm" kind="agent" label="Claude Code" icon="sparkles" />
          <Avatar kind="agent" label="Claude Code" icon="sparkles" />
          <Avatar size="lg" kind="agent" label="Claude Code" icon="sparkles" />
          <Avatar kind="quiet" label="Subagente, terminou" icon="hierarchy" />
        </Row>
        <Row label="Bots">
          <For each={BOT_COLORS}>
            {(color) => <Avatar kind="bot" color={color} label={`Bot ${color}`} icon="robot" size="lg" />}
          </For>
        </Row>
        <Row label="Presença">
          <For each={PRESENCES}>
            {(item) => (
              <Avatar
                kind="bot"
                color="teal"
                size="lg"
                icon="robot"
                label={`Tess, ${item.label}`}
                presence={item.presence}
              />
            )}
          </For>
          <Avatar kind="agent" icon="sparkles" label="Claude Code, trabalhando" presence="working" size="lg" />
        </Row>
      </Section>

      <Section title="Carregando" guide="DESIGN.md › Movimento">
        <Row>
          <Spinner label={i18n.t("ui.loading")} />
          <span class="muted small">Rodando os testes…</span>
        </Row>
      </Section>

      <Section title="Toast" guide="guide-avisos.html">
        <div class="g-toasts">
          <Toast
            toaster={toaster}
            dismissLabel={i18n.t("ui.toast.dismiss")}
            toast={staticToast(-1, {
              message: "Tess · QA apagado",
              action: { label: "Desfazer", onAction: () => undefined },
              remaining: 8000,
            })}
          />
          <Toast
            toaster={toaster}
            dismissLabel={i18n.t("ui.toast.dismiss")}
            toast={staticToast(-2, { message: "Caminho copiado" })}
          />
          <Toast
            toaster={toaster}
            dismissLabel={i18n.t("ui.toast.dismiss")}
            toast={staticToast(-3, {
              message: "Não deu para desfazer: o arquivo mudou",
              tone: "danger",
              dismissible: true,
              secondary: { label: "Ver log", onAction: () => undefined },
            })}
          />
        </div>
        <Row>
          <Button size="sm" onClick={showUndo}>
            Com Desfazer
          </Button>
          <Button size="sm" onClick={showPlain}>
            Sem ação
          </Button>
          <Button size="sm" onClick={showFailed}>
            Desfazer falhou
          </Button>
        </Row>
        <Show when={props.primary}>
          <Toaster toaster={toaster} label={i18n.t("ui.toast.region")} dismissLabel={i18n.t("ui.toast.dismiss")} />
        </Show>
        <Show when={startOpen("toast")}>{(_) => <>{void showUndo()}</>}</Show>
      </Section>

      <Section title="Rolagem" guide="tokens">
        <ScrollArea class="g-scroll" label="Arquivos mudados">
          <For each={FILES}>{(file) => <div class="g-file mono">{file}</div>}</For>
        </ScrollArea>
      </Section>

      <Section title="Painéis redimensionáveis" guide="guide-pecas-telas.html">
        <div class="g-split">
          <SplitPane
            label={i18n.t("ui.splitPane.resize")}
            storageKey={props.primary ? "disruptive:split:gallery" : undefined}
            defaultSize={220}
            min={160}
            max={360}
            start={<div class="g-pane muted small">Barra lateral (arraste ou use as setas)</div>}
            end={
              <SplitPane
                orientation="vertical"
                sized="end"
                label={i18n.t("ui.splitPane.resize")}
                defaultSize={80}
                min={48}
                max={160}
                start={<div class="g-pane muted small">Conversa</div>}
                end={<div class="g-pane muted small mono">Terminal</div>}
              />
            }
          />
        </div>
      </Section>
    </div>
  );
}

function Gallery(): JSX.Element {
  const params = readParams();
  const [mode, setMode] = createSignal<ThemeMode>(params.theme);
  const themes = createMemo((): readonly ("light" | "dark")[] => {
    const current = mode();
    return current === "both" ? ["light", "dark"] : [current];
  });
  const setTheme = (next: ThemeMode): void => {
    setMode(next);
    document.documentElement.dataset.theme = next === "dark" ? "dark" : "light";
    history.replaceState(null, "", `#/dev/gallery?theme=${next}`);
  };
  document.documentElement.dataset.theme = params.theme === "dark" ? "dark" : "light";

  return (
    <div class="g-root">
      <header class="g-top">
        <strong>packages/ui</strong>
        <span class="muted small">galeria de desenvolvimento · não vai para o build</span>
        <div class="g-modes">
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
      <div class="g-columns">
        <For each={themes()}>
          {(theme, index) => (
            <div class="g-column theme-scope" data-theme={theme}>
              <Board primary={index() === 0} open={params.open} />
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

export function mount(root: HTMLElement): void {
  render(
    () => (
      <I18nProvider locale="pt-BR">
        <Gallery />
      </I18nProvider>
    ),
    root,
  );
}
