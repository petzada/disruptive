/**
 * Tile Skills de Ferramentas (spec M4-08 [4.8.3], rota `/skills`): lista com busca, uma skill com o conteúdo e o
 * histórico de versões, o editor de `SKILL.md` e a importação por zip ou link do GitHub. Sem tela própria no
 * design: montada com o cabeçalho das telas de bots, as linhas de `guide-linhas-bot.html`, o vazio de
 * `guide-vazio.html` e o diff de `guide-proposta.html` (registrado no `DESIGN.md`).
 *
 * O conteúdo de uma skill é dado de terceiros ou do dono: sempre exibido como texto, nunca executado nem
 * renderizado como HTML. O modo simples esconde ids, origem exata (repositório e SHA) e tipos de arquivo; o
 * Avançado mostra.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Badge, Button, Checkbox, Icon, Input } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, onCleanup, onSettled, Show, Switch, useContext } from "solid-js";

import { InboxContext } from "../../lib/bots/conversation.ts";
import { type Skill, type SkillApi, type SkillVersionDetail, skillFailure } from "../../lib/bots/skills.ts";
import { useUiMode } from "../../lib/prefs/uiMode.ts";
import { SimpleModeHint, UiModeSwitch } from "../../shell/UiModeSwitch.tsx";
import { ImportSheet } from "./ImportSheet.tsx";
import { SkillEditor } from "./SkillEditor.tsx";
import { SkillDetail } from "./SkillVersions.tsx";
import "./skills.css";

type View =
  | { readonly kind: "list" }
  | { readonly kind: "detail"; readonly skillId: string }
  | { readonly kind: "new" }
  | { readonly kind: "edit"; readonly skill: Skill; readonly detail: SkillVersionDetail };

type Status = "loading" | "ready" | "failed" | "offline";

const SEARCH_DELAY_MS = 250;

/** A rota `/skills`. A API vem do contexto da DM (a mesma das Rotinas); sem VPS, a tela diz como conectar. */
export function SkillsPage(): JSX.Element {
  const api = useContext(InboxContext)?.api?.skills;
  return <Skills api={api} />;
}

/** As linhas da lista: setas andam entre as skills, Home e End vão às pontas. */
export function rowKeyTarget(key: string, index: number, count: number): number | undefined {
  if (count <= 0) return undefined;
  const next =
    key === "ArrowDown"
      ? index + 1
      : key === "ArrowUp"
        ? index - 1
        : key === "Home"
          ? 0
          : key === "End"
            ? count - 1
            : undefined;
  return next !== undefined && next >= 0 && next < count && next !== index ? next : undefined;
}

/** A tela, com a API injetável (os testes passam a sua). */
export function Skills(props: { readonly api: SkillApi | undefined }): JSX.Element {
  const i18n = useI18n();
  const uiMode = useUiMode();
  const [items, setItems] = createSignal<Skill[]>([]);
  const [status, setStatus] = createSignal<Status>("loading");
  const [query, setQuery] = createSignal("");
  const [archived, setArchived] = createSignal(false);
  const [view, setView] = createSignal<View>({ kind: "list" });
  const [importing, setImporting] = createSignal(false);
  const [notice, setNotice] = createSignal<TranslationKey>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request = 0;
  onCleanup(() => clearTimeout(timer));

  const searching = createMemo(() => query().trim() !== "");
  const editing = createMemo(() => {
    const current = view();
    return current.kind === "edit" ? current : undefined;
  });
  const showing = createMemo(() => {
    const current = view();
    return current.kind === "detail" ? current : undefined;
  });

  async function load(text = query(), withArchived = archived()) {
    const api = props.api;
    if (api === undefined) {
      setStatus("offline");
      return;
    }
    const mine = ++request;
    setStatus("loading");
    try {
      const rows = await api.list(text, withArchived);
      if (mine !== request) return;
      setItems(rows);
      setStatus("ready");
    } catch (cause) {
      if (mine !== request) return;
      setStatus(skillFailure(cause).kind === "offline" ? "offline" : "failed");
    }
  }

  onSettled(() => {
    void load();
  });

  const search = (text: string) => {
    setQuery(text);
    clearTimeout(timer);
    timer = setTimeout(() => void load(text), SEARCH_DELAY_MS);
  };

  const openList = (message?: TranslationKey) => {
    setNotice(message);
    setView({ kind: "list" });
    void load();
  };

  const opened = (skill: Skill, message?: TranslationKey) => {
    setNotice(message);
    setView({ kind: "detail", skillId: skill.id });
    void load();
  };

  const onRowKey = (event: KeyboardEvent & { currentTarget: HTMLButtonElement }) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const list = event.currentTarget.closest(".sk-list");
    const rows = list === null ? [] : Array.from(list.querySelectorAll<HTMLButtonElement>(".sk-row"));
    const next = rowKeyTarget(event.key, rows.indexOf(event.currentTarget), rows.length);
    if (next === undefined) return;
    event.preventDefault();
    rows[next]?.focus();
  };

  const sourceLabel = (skill: Skill) => i18n.t(`skills.source.${skill.sourceKind}` as TranslationKey);

  return (
    <div class="ap-page sk-page">
      <header class="thread-head ap-page-head">
        <Icon name="book" />
        <div class="who">
          <b>{i18n.t("skills.title")}</b>
          <span class="cap">{i18n.t("skills.subtitle")}</span>
        </div>
        <span class="ap-head-spacer" />
        <UiModeSwitch />
        <Button variant="secondary" icon="upload" disabled={props.api === undefined} onClick={() => setImporting(true)}>
          {i18n.t("skills.import.open")}
        </Button>
        <Button
          variant="primary"
          icon="plus"
          disabled={props.api === undefined}
          onClick={() => {
            setNotice(undefined);
            setView({ kind: "new" });
          }}
        >
          {i18n.t("skills.new")}
        </Button>
      </header>
      <div class="ap-scroll">
        <div class="ap-col sk-col">
          <Show when={notice()}>
            {(key) => (
              <div class="notice" role="status">
                <Icon name="info-circle" />
                <span class="notice-text">{i18n.t(key())}</span>
              </div>
            )}
          </Show>
          <Switch>
            <Match when={props.api === undefined || status() === "offline"}>
              <div class="empty sk-empty">
                <div class="empty-ico">
                  <Icon name="plug-x" />
                </div>
                <h2 class="empty-title">{i18n.t("skills.offline.title")}</h2>
                <p class="empty-text">{i18n.t("skills.offline.text")}</p>
              </div>
            </Match>
            <Match when={view().kind === "new" && props.api}>
              {(api) => (
                <SkillEditor
                  api={api()}
                  onSaved={(skill) => opened(skill, "skills.saved.created")}
                  onCancel={() => openList()}
                />
              )}
            </Match>
            <Match when={editing()}>
              {(edit) => (
                <Show when={props.api}>
                  {(api) => (
                    <SkillEditor
                      api={api()}
                      skill={edit().skill}
                      detail={edit().detail}
                      onSaved={(skill) => opened(skill, "skills.saved.version")}
                      onCancel={() => setView({ kind: "detail", skillId: edit().skill.id })}
                    />
                  )}
                </Show>
              )}
            </Match>
            <Match when={showing()}>
              {(detail) => (
                <Show when={props.api}>
                  {(api) => (
                    <SkillDetail
                      api={api()}
                      skillId={detail().skillId}
                      advanced={uiMode.advanced()}
                      onBack={() => openList()}
                      onEdit={(skill, current) => {
                        setNotice(undefined);
                        setView({ kind: "edit", skill, detail: current });
                      }}
                      onGone={() => openList("skills.errors.gone")}
                    />
                  )}
                </Show>
              )}
            </Match>
            <Match when={true}>
              <div class="sk-toolbar">
                <Input
                  type="search"
                  class="sk-search"
                  label={i18n.t("skills.search.label")}
                  placeholder={i18n.t("skills.search.placeholder")}
                  maxlength={120}
                  value={query()}
                  onInput={(event) => search(event.currentTarget.value)}
                />
                <Checkbox
                  label={i18n.t("skills.search.archived")}
                  checked={archived()}
                  onChange={(checked: boolean) => {
                    setArchived(checked);
                    void load(query(), checked);
                  }}
                />
                <Button variant="ghost" icon="refresh" onClick={() => void load()}>
                  {i18n.t("skills.refresh")}
                </Button>
              </div>
              <Switch>
                <Match when={status() === "loading" && items().length === 0}>
                  <p class="cap" role="status">
                    {i18n.t("skills.loading")}
                  </p>
                </Match>
                <Match when={status() === "failed"}>
                  <div class="notice danger" role="alert">
                    <Icon name="alert-circle" />
                    <span class="notice-text">{i18n.t("skills.errors.load")}</span>
                    <Button size="sm" variant="ghost" onClick={() => void load()}>
                      {i18n.t("skills.retry")}
                    </Button>
                  </div>
                </Match>
                <Match when={items().length === 0 && searching()}>
                  <div class="empty sm sk-empty">
                    <div class="empty-ico">
                      <Icon name="search" />
                    </div>
                    <h2 class="empty-title">{i18n.t("skills.empty.searchTitle", { query: query().trim() })}</h2>
                    <p class="empty-text">{i18n.t("skills.empty.searchText")}</p>
                    <div class="actions">
                      <Button size="sm" variant="ghost" onClick={() => search("")}>
                        {i18n.t("skills.search.clear")}
                      </Button>
                    </div>
                  </div>
                </Match>
                <Match when={items().length === 0}>
                  <div class="empty sk-empty">
                    <div class="empty-ico">
                      <Icon name="book" />
                    </div>
                    <h2 class="empty-title">{i18n.t("skills.empty.title")}</h2>
                    <p class="empty-text">{i18n.t("skills.empty.text")}</p>
                    <div class="actions">
                      <Button variant="primary" icon="plus" onClick={() => setView({ kind: "new" })}>
                        {i18n.t("skills.new")}
                      </Button>
                      <Button variant="secondary" icon="upload" onClick={() => setImporting(true)}>
                        {i18n.t("skills.import.open")}
                      </Button>
                    </div>
                  </div>
                </Match>
                <Match when={true}>
                  <p class="cap sk-hint">{i18n.t("skills.keyboardHint")}</p>
                  <ul class="sk-list" aria-label={i18n.t("skills.listLabel")}>
                    <For each={items()}>
                      {(skill) => (
                        <li>
                          <button
                            type="button"
                            class="sk-row"
                            data-skill={skill.id}
                            onClick={() => {
                              setNotice(undefined);
                              setView({ kind: "detail", skillId: skill.id });
                            }}
                            onKeyDown={onRowKey}
                          >
                            <span class="sk-row-icon" aria-hidden="true">
                              <Icon name="file-text" />
                            </span>
                            <span class="sk-row-text">
                              <b class="sk-row-name">{skill.name}</b>
                              <span class="cap sk-row-desc">{skill.description}</span>
                            </span>
                            <span class="sk-row-meta">
                              <Show when={skill.archivedAt !== undefined}>
                                <Badge>{i18n.t("skills.archived")}</Badge>
                              </Show>
                              <Show
                                when={skill.currentVersion}
                                fallback={<Badge tone="warn">{i18n.t("skills.staged")}</Badge>}
                              >
                                {(current) => (
                                  <span class="cap">{i18n.t("skills.versionShort", { number: current().number })}</span>
                                )}
                              </Show>
                              <span class="cap">{sourceLabel(skill)}</span>
                            </span>
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                </Match>
              </Switch>
              <SimpleModeHint text={i18n.t("skills.simpleHint")} />
            </Match>
          </Switch>
        </div>
      </div>
      <Show when={props.api}>
        {(api) => (
          <ImportSheet
            api={api()}
            open={importing()}
            advanced={uiMode.advanced()}
            onClose={() => setImporting(false)}
            onPublished={(skill) => {
              setImporting(false);
              opened(skill, "skills.saved.imported");
            }}
          />
        )}
      </Show>
    </div>
  );
}
