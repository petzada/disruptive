import type { BotProject, Routine, RoutineDraft, RoutineRun } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, Icon, type IconName } from "@disruptive/ui";
import { createMemo, createSignal, For, onSettled, Show, useContext } from "solid-js";
import { InboxContext } from "../lib/bots/conversation.ts";
import { useBotRoster } from "../lib/bots/roster.ts";
import { type CopySecret, edits, filtered, type Tab, tabKey, tabs } from "../lib/bots/routines.ts";
import { useUiMode } from "../lib/prefs/uiMode.ts";
import { SimpleModeHint, UiModeSwitch } from "../shell/UiModeSwitch.tsx";
import { RoutineEditor, RoutineRules, stack, trigger, useLabels, WebhookCopy } from "./RoutineEditor.tsx";
import { RoutinePanel } from "./RoutinePanel.tsx";

const PANEL_ID = "routine-detail";
const TITLE_ID = "routine-detail-title";
const CREATE_ID = "routine-create";
/** Ícone de cada estado de execução no histórico do painel (design: `.run` com check verde ou alerta vermelho). */
function runIcon(status: RoutineRun["status"]): IconName {
  return status === "succeeded" ? "circle-check" : status === "failed" ? "alert-circle" : "clock-hour-4";
}
/** Põe o foco no elemento quando a tela assentar (o painel e as linhas são montados depois da mudança de estado). */
function focusLater(find: () => HTMLElement | null | undefined) {
  const place = () => {
    const el = find();
    if (el && document.activeElement !== el) el.focus();
  };
  queueMicrotask(place);
  setTimeout(place, 0);
}

/**
 * Rotinas (spec M3-05). No modo simples (spec M3-08 [3.8.3]) ficam escondidos a URL e o segredo do webhook, a troca
 * do segredo, os identificadores das ações e os códigos de erro das execuções. Um segredo recém-criado aparece nos
 * dois modos, porque só dá para copiá-lo uma vez.
 *
 * O detalhe, a criação e a edição abrem no painel lateral (#312). Ao abrir, o foco vai ao título do painel; `Esc` ou
 * o botão de fechar devolvem o foco ao nome da rotina na lista (ou a "Criar rotina", se era uma rotina nova).
 */
export function RoutinesPage() {
  const t = useLabels(),
    i = useI18n(),
    uiMode = useUiMode(),
    bots = useContext(InboxContext)?.api,
    api = bots?.routines,
    roster = useBotRoster();
  const [items, setItems] = createSignal<Routine[]>([]),
    [projects, setProjects] = createSignal<BotProject[]>([]);
  const [tab, setTab] = createSignal<Tab>("all"),
    [selected, select] = createSignal<Routine>(),
    [editing, edit] = createSignal(false);
  const [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal(false),
    [queued, setQueued] = createSignal(false);
  const [confirm, setConfirm] = createSignal<"remove" | "rotate">();
  const [secret, setSecret] = createSignal<{ copy: CopySecret | undefined }>();
  const [scope, setScope] = createSignal("");
  const [runs, setRuns] = createSignal<readonly RoutineRun[]>([]),
    [cursor, setCursor] = createSignal<string | null>(null),
    [loadingRuns, setLoadingRuns] = createSignal(false);
  const visible = createMemo(() => filtered(items(), tab()));
  const panelOpen = createMemo(() => tab() !== "history" && (editing() || selected() !== undefined));
  const destinations = createMemo(() =>
    projects()
      .filter((p) => !p.archivedAt)
      .flatMap((p) =>
        p.botIds.map((botId) => ({
          id: `${p.id}/${botId}`,
          projectId: p.id,
          botId,
          label: `${p.name} · ${roster?.byId(botId)?.name ?? botId}`,
        })),
      ),
  );
  const date = (value: string) =>
    new Date(value).toLocaleString(i.locale(), { dateStyle: "short", timeStyle: "short" });
  const status = (s: RoutineRun["status"]) => t(s === "failed" ? "failure" : s);
  const botName = (r: Routine) => roster?.byId(r.botId)?.name ?? r.botId;
  const projectName = (r: Routine) => projects().find((p) => p.id === r.projectId)?.name ?? "";
  async function perform(fn: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    setQueued(false);
    setError(false);
    try {
      if (!api) throw new Error();
      await fn();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  function reset(r?: Routine) {
    select(r);
    edit(false);
    setConfirm(undefined);
    setSecret(undefined);
    setQueued(false);
    setRuns([]);
    setCursor(null);
  }
  const focusTitle = () => focusLater(() => document.getElementById(TITLE_ID));
  /** Fecha o painel e devolve o foco ao item da lista que o abriu (ou à aba, se o item sumiu). */
  function close() {
    const id = selected()?.id;
    reset();
    focusLater(
      () =>
        (id ? document.querySelector<HTMLElement>(`[data-routine="${id}"]`) : document.getElementById(CREATE_ID)) ??
        document.getElementById(`tab-${tab()}`),
    );
  }
  function load() {
    void perform(async () => {
      if (!api || !bots) return;
      const [rows, groups] = await Promise.all([api.list(), bots.projects()]);
      setItems(rows);
      setProjects(groups);
      reset();
      setTab("all");
    });
  }
  onSettled(() => {
    load();
  });
  /** Histórico de execuções da rotina, sem travar as ações do painel enquanto carrega. */
  function loadRuns(r: Routine, after?: string) {
    if (!api || loadingRuns()) return;
    setLoadingRuns(true);
    api
      .runs(r.id, after)
      .then((page) => {
        if (selected()?.id !== r.id) return;
        setRuns((old) => (after ? [...old, ...page.items] : page.items));
        setCursor(page.nextCursor);
      })
      .catch(() => setError(true))
      .finally(() => setLoadingRuns(false));
  }
  function show(r: Routine) {
    if (busy()) return;
    reset(r);
    setError(false);
    loadRuns(r);
    focusTitle();
  }
  function history(r: Routine) {
    reset(r);
    loadRuns(r);
  }
  function change(next: Tab) {
    if (busy()) return;
    reset();
    setTab(next);
    const first = items()[0];
    if (next === "history" && first) history(first);
  }
  function replace(r: Routine, copy?: CopySecret) {
    setItems((old) => [r, ...old.filter((x) => x.id !== r.id)]);
    select(r);
    edit(false);
    setConfirm(undefined);
    setSecret({ copy });
  }
  function save(d: RoutineDraft) {
    void perform(async () => {
      if (!api || !bots) return;
      const r = selected();
      if (r) {
        replace(await api.patch(r, edits(d)));
        focusTitle();
        return;
      }
      const target = destinations().find((x) => x.id === scope());
      if (!target) throw new Error();
      const { botId, projectId } = target;
      const dm = await bots.openDm(botId, projectId);
      if (dm.projectId !== projectId) throw new Error();
      const created = await api.create({ ...d, botId, projectId, conversationId: dm.conversationId });
      setTab("all");
      replace(created.routine, created.copy);
      focusTitle();
    });
  }
  function act(r: Routine, action: "toggle" | "run" | "remove" | "rotate") {
    void perform(async () => {
      if (!api) return;
      if (action === "toggle") {
        replace(await api.patch(r, { state: r.state === "active" ? "paused" : "active" }));
        return;
      }
      if (action === "run") {
        await api.run(r.id);
        setQueued(true);
        return;
      }
      if (confirm() !== action) {
        setConfirm(action);
        return;
      }
      if (action === "remove") {
        await api.remove(r.id);
        setItems((old) => old.filter((x) => x.id !== r.id));
        close();
      } else {
        setSecret({ copy: await api.rotate(r.id) });
        setConfirm(undefined);
      }
    });
  }
  return (
    <div class="ap-page">
      <header class="thread-head ap-page-head">
        <Icon name="calendar-time" />
        <div class="who">
          <b>{t("title")}</b>
          <span class="cap">
            {t("subtitle", { count: items().length, failed: filtered(items(), "failed").length })}
          </span>
        </div>
        <span class="ap-head-spacer" />
        <UiModeSwitch />
        <Button variant="secondary" disabled={busy()} onClick={load}>
          {t("refresh")}
        </Button>
        <Button
          id={CREATE_ID}
          icon="plus"
          disabled={busy() || !destinations().length}
          aria-expanded={editing() && !selected() ? "true" : "false"}
          aria-controls={editing() && !selected() ? PANEL_ID : undefined}
          onClick={() => {
            reset();
            setTab("all");
            setScope(destinations()[0]?.id ?? "");
            edit(true);
            focusTitle();
          }}
        >
          {t("create")}
        </Button>
      </header>
      <div role="tablist" class="ap-tabs" aria-label={t("title")}>
        <For each={tabs}>
          {(key) => (
            <button
              type="button"
              class={["ap-tab", { selected: tab() === key }]}
              role="tab"
              id={`tab-${key}`}
              aria-controls="routine-panel"
              aria-selected={tab() === key ? "true" : "false"}
              tabindex={tab() === key ? 0 : -1}
              onClick={() => change(key)}
              onKeyDown={(e) => {
                const next = tabKey(key, e.key);
                if (next && !busy()) {
                  e.preventDefault();
                  change(next);
                  document.getElementById(`tab-${next}`)?.focus();
                }
              }}
            >
              {t(key)}
              <Show when={key !== "history"}>
                {/* String: o 0 numérico não cria nó de texto em alguns DOMs e quebra a atualização. */}
                <span class="ap-tab-count">{String(filtered(items(), key).length)}</span>
              </Show>
            </button>
          )}
        </For>
      </div>
      <div class="scroll ap-scroll" role="tabpanel" id="routine-panel" aria-labelledby={`tab-${tab()}`}>
        <div class={["rt-layout", { "with-detail": panelOpen() }]}>
          <div class="rt-main" style={stack}>
            <Show when={busy()}>
              <span role="status">{t("loading")}</span>
            </Show>
            <Show when={error() && !panelOpen()}>
              <span role="alert">{t("error")}</span>
            </Show>
            <Show when={!busy() && !visible().length}>
              <span>{t("empty")}</span>
            </Show>
            <Show when={visible().length}>
              <Show
                when={tab() === "history"}
                fallback={
                  <div style={{ "overflow-x": "auto" }}>
                    <table class="ktable rt-table" style={{ "text-align": "left" }}>
                      <thead>
                        <tr>
                          <th>{t("next")}</th>
                          <th>{t("name")}</th>
                          <th>{t("who")}</th>
                          <th>{t("when")}</th>
                          <th>{t("last")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={visible()}>
                          {(r) => (
                            <tr class={{ selected: panelOpen() && selected()?.id === r.id }}>
                              <td>
                                {r.state === "paused" ? t("pausedOne") : r.nextRunAt ? date(r.nextRunAt) : t("event")}
                              </td>
                              <td>
                                <Button
                                  variant="ghost"
                                  data-routine={r.id}
                                  disabled={busy()}
                                  aria-expanded={panelOpen() && selected()?.id === r.id ? "true" : "false"}
                                  aria-controls={panelOpen() && selected()?.id === r.id ? PANEL_ID : undefined}
                                  onClick={() => show(r)}
                                  onKeyDown={(e) => {
                                    // Com o foco na lista, Esc também fecha o painel não modal.
                                    if (e.key === "Escape" && panelOpen()) {
                                      e.preventDefault();
                                      close();
                                    }
                                  }}
                                >
                                  {r.name}
                                </Button>
                              </td>
                              <td>
                                {botName(r)} · {projectName(r)}
                              </td>
                              <td>{trigger(r, t)}</td>
                              <td>
                                {r.lastRunStatus ? status(r.lastRunStatus) : t("never")}{" "}
                                {r.lastRunAt && date(r.lastRunAt)}
                              </td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                    <p class="cap">{t("hint")}</p>
                  </div>
                }
              >
                <label>
                  {t("name")}
                  <select
                    class="text"
                    disabled={busy() || loadingRuns()}
                    value={selected()?.id}
                    onChange={(e) => {
                      const id = e.currentTarget.value;
                      const r = items().find((x) => x.id === id);
                      if (r) history(r);
                    }}
                  >
                    <For each={items()}>
                      {(r) => (
                        <option value={r.id}>
                          {r.name} · {roster?.byId(r.botId)?.name}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
                <For each={runs()} fallback={<span>{loadingRuns() ? t("loading") : t("never")}</span>}>
                  {(r) => (
                    <div>
                      {date(r.startedAt)} · {t(r.triggerSource)} · {status(r.status)}{" "}
                      <Show when={uiMode.advanced()}>{r.errorCode}</Show>
                    </div>
                  )}
                </For>
                <Show when={cursor()}>
                  {(after) => (
                    <Button
                      disabled={loadingRuns()}
                      onClick={() => {
                        const r = selected();
                        if (r) loadRuns(r, after());
                      }}
                    >
                      {t("more")}
                    </Button>
                  )}
                </Show>
              </Show>
            </Show>
          </div>
          <Show when={panelOpen()}>
            <RoutinePanel
              id={PANEL_ID}
              titleId={TITLE_ID}
              title={selected()?.name ?? t("createTitle")}
              subtitle={
                <Show when={selected()}>
                  {(r) => (
                    <span class="cap">
                      {t("owner", { bot: botName(r()), project: projectName(r()) })}
                      <Show when={r().state === "paused"}> · {t("pausedOne")}</Show>
                    </span>
                  )}
                </Show>
              }
              closeLabel={t("closeDetail")}
              onClose={close}
            >
              <Show when={error()}>
                <div class="rt-sec">
                  <span role="alert">{t("error")}</span>
                </div>
              </Show>
              <Show
                when={!editing() && selected()}
                fallback={
                  <div class="rt-sec" style={stack}>
                    <Show when={selected()}>
                      <span class="rt-sec-title">{t("editTitle")}</span>
                    </Show>
                    <Show when={!selected()}>
                      <label style={stack}>
                        {t("destination")}
                        <select class="text" value={scope()} onChange={(e) => setScope(e.currentTarget.value)}>
                          <For each={destinations()}>{(x) => <option value={x.id}>{x.label}</option>}</For>
                        </select>
                      </label>
                    </Show>
                    <RoutineEditor
                      initial={selected()}
                      busy={busy()}
                      onSave={save}
                      onCancel={() => {
                        if (!selected()) {
                          close();
                          return;
                        }
                        edit(false);
                        focusTitle();
                      }}
                    />
                  </div>
                }
              >
                {(r) => (
                  <>
                    <div class="rt-sec">
                      <span class="rt-sec-title">{t("when")}</span>
                      <div>{trigger(r(), t)}</div>
                      <Show when={r().state !== "paused" && r().nextRunAt}>
                        {(next) => <div class="cap">{t("nextAt", { date: date(next()) })}</div>}
                      </Show>
                    </div>
                    <div class="rt-sec">
                      <span class="rt-sec-title">{t("prompt")}</span>
                      <div class="rt-prompt">{r().prompt}</div>
                    </div>
                    <div class="rt-sec" style={stack}>
                      <span class="rt-sec-title">{t("rules")}</span>
                      <RoutineRules draft={r()} technical={uiMode.advanced()} />
                    </div>
                    <Show when={r().triggerConfig.hookId && (uiMode.advanced() || secret()?.copy !== undefined)}>
                      <div class="rt-sec">
                        <span class="rt-sec-title">{t("webhookTitle")}</span>
                        <WebhookCopy routine={r()} copy={secret()?.copy} onCopied={() => setSecret(undefined)} />
                      </div>
                    </Show>
                    <div class="rt-sec">
                      <span class="rt-sec-title">{t("recent")}</span>
                      <div class="rt-runs">
                        <For
                          each={runs()}
                          fallback={<span class="cap">{loadingRuns() ? t("loading") : t("never")}</span>}
                        >
                          {(run) => (
                            <div class="rt-run">
                              <Icon
                                name={runIcon(run.status)}
                                class={{ ok: run.status === "succeeded", err: run.status === "failed" }}
                              />
                              <span class="rt-run-when">{date(run.startedAt)}</span>
                              <span class="cap">
                                {t(run.triggerSource)} · {status(run.status)}
                                <Show when={uiMode.advanced() && run.errorCode}>{(code) => <> · {code()}</>}</Show>
                              </span>
                            </div>
                          )}
                        </For>
                      </div>
                      <Show when={cursor()}>
                        {(after) => (
                          <Button size="sm" disabled={loadingRuns()} onClick={() => loadRuns(r(), after())}>
                            {t("more")}
                          </Button>
                        )}
                      </Show>
                    </div>
                    <Show when={queued()}>
                      <span role="status" class="rt-queued">
                        {t("queued")}
                      </span>
                    </Show>
                    <div class="rt-acts">
                      <Button
                        variant="primary"
                        disabled={busy() || r().state === "paused"}
                        onClick={() => act(r(), "run")}
                      >
                        {t("run")}
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy()}
                        onClick={() => {
                          edit(true);
                          focusTitle();
                        }}
                      >
                        {t("edit")}
                      </Button>
                      <Button variant="secondary" disabled={busy()} onClick={() => act(r(), "toggle")}>
                        {t(r().state === "paused" ? "resume" : "pause")}
                      </Button>
                      <Show when={uiMode.advanced() && r().triggerConfig.hookId}>
                        <Button variant="secondary" disabled={busy()} onClick={() => act(r(), "rotate")}>
                          {t(confirm() === "rotate" ? "confirmRotate" : "rotate")}
                        </Button>
                      </Show>
                      <Button
                        variant={confirm() === "remove" ? "danger" : "secondary"}
                        destructive={confirm() !== "remove"}
                        disabled={busy()}
                        onClick={() => act(r(), "remove")}
                      >
                        {t(confirm() === "remove" ? "confirm" : "remove")}
                      </Button>
                    </div>
                    <SimpleModeHint text={i.t("uiMode.routineHint")} />
                  </>
                )}
              </Show>
            </RoutinePanel>
          </Show>
        </div>
      </div>
    </div>
  );
}
