import type { BotProject, Routine, RoutineDraft, RoutineRun } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, Icon } from "@disruptive/ui";
import { createMemo, createSignal, For, onSettled, Show, useContext } from "solid-js";
import { InboxContext } from "../lib/bots/conversation.ts";
import { useBotRoster } from "../lib/bots/roster.ts";
import { type CopySecret, edits, filtered, type Tab, tabKey, tabs } from "../lib/bots/routines.ts";
import { useUiMode } from "../lib/prefs/uiMode.ts";
import { SimpleModeHint, UiModeSwitch } from "../shell/UiModeSwitch.tsx";
import { actions, RoutineEditor, RoutineSummary, stack, trigger, useLabels, WebhookCopy } from "./RoutineEditor.tsx";

/**
 * Rotinas (spec M3-05). No modo simples (spec M3-08 [3.8.3]) ficam escondidos a URL e o segredo do webhook, a troca
 * do segredo, os identificadores das ações e os códigos de erro das execuções. Um segredo recém-criado aparece nos
 * dois modos, porque só dá para copiá-lo uma vez.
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
    [cursor, setCursor] = createSignal<string | null>(null);
  const visible = createMemo(() => filtered(items(), tab()));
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
  function open(r?: Routine) {
    select(r);
    edit(false);
    setConfirm(undefined);
    setSecret(undefined);
    setQueued(false);
    setRuns([]);
    setCursor(null);
  }
  function load() {
    void perform(async () => {
      if (!api || !bots) return;
      const [rows, groups] = await Promise.all([api.list(), bots.projects()]);
      setItems(rows);
      setProjects(groups);
      open();
      setTab("all");
    });
  }
  onSettled(() => {
    load();
  });
  function history(r: Routine, after?: string) {
    void perform(async () => {
      if (!api) return;
      if (!after) open(r);
      const page = await api.runs(r.id, after);
      setRuns((old) => (after ? [...old, ...page.items] : page.items));
      setCursor(page.nextCursor);
    });
  }
  function change(next: Tab) {
    if (busy()) return;
    open();
    setTab(next);
    const first = items()[0];
    if (next === "history" && first) history(first);
  }
  function replace(r: Routine, copy?: CopySecret) {
    setItems((old) => [r, ...old.filter((x) => x.id !== r.id)]);
    open(r);
    setSecret({ copy });
  }
  function save(d: RoutineDraft) {
    void perform(async () => {
      if (!api || !bots) return;
      const r = selected();
      if (r) {
        replace(await api.patch(r, edits(d)));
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
        open();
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
          icon="plus"
          disabled={busy() || !destinations().length}
          onClick={() => {
            open();
            setTab("all");
            setScope(destinations()[0]?.id ?? "");
            edit(true);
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
        <div style={{ ...stack, padding: "var(--space-5)" }}>
          <Show when={busy()}>
            <span role="status">{t("loading")}</span>
          </Show>
          <Show when={error()}>
            <span role="alert">{t("error")}</span>
          </Show>
          <Show when={queued()}>
            <span role="status">{t("queued")}</span>
          </Show>
          <Show when={editing()}>
            <Show when={!selected()}>
              <label>
                {t("destination")}
                <select class="text" value={scope()} onChange={(e) => setScope(e.currentTarget.value)}>
                  <For each={destinations()}>{(x) => <option value={x.id}>{x.label}</option>}</For>
                </select>
              </label>
            </Show>
            <RoutineEditor initial={selected()} busy={busy()} onSave={save} onCancel={() => edit(false)} />
          </Show>
          <Show when={!editing() && tab() !== "history" && selected()}>
            {(r) => (
              <article class="card">
                <div class="card-body" style={stack}>
                  <RoutineSummary draft={r()} technical={uiMode.advanced()} />
                  <Show when={uiMode.advanced() || secret()?.copy !== undefined}>
                    <WebhookCopy routine={r()} copy={secret()?.copy} onCopied={() => setSecret(undefined)} />
                  </Show>
                  <div style={actions}>
                    <Button
                      variant="primary"
                      disabled={busy() || r().state === "paused"}
                      onClick={() => act(r(), "run")}
                    >
                      {t("run")}
                    </Button>
                    <Button variant="secondary" disabled={busy()} onClick={() => edit(true)}>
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
                    <Button variant="danger" disabled={busy()} onClick={() => act(r(), "remove")}>
                      {t(confirm() === "remove" ? "confirm" : "remove")}
                    </Button>
                    <Button variant="ghost" disabled={busy()} onClick={() => open()}>
                      {t("cancel")}
                    </Button>
                  </div>
                  <SimpleModeHint text={i.t("uiMode.routineHint")} />
                </div>
              </article>
            )}
          </Show>
          <Show when={!busy() && !visible().length}>
            <span>{t("empty")}</span>
          </Show>
          <Show when={!editing() && visible().length}>
            <Show
              when={tab() === "history"}
              fallback={
                <div style={{ "overflow-x": "auto" }}>
                  <table class="ktable" style={{ "text-align": "left" }}>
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
                          <tr>
                            <td>
                              {r.state === "paused" ? t("pausedOne") : r.nextRunAt ? date(r.nextRunAt) : t("event")}
                            </td>
                            <td>
                              <Button variant="ghost" disabled={busy()} onClick={() => open(r)}>
                                {r.name}
                              </Button>
                            </td>
                            <td>
                              {roster?.byId(r.botId)?.name ?? r.botId} ·{" "}
                              {projects().find((p) => p.id === r.projectId)?.name}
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
                  disabled={busy()}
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
              <For each={runs()} fallback={<span>{t("never")}</span>}>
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
                    disabled={busy()}
                    onClick={() => {
                      const r = selected();
                      if (r) history(r, after());
                    }}
                  >
                    {t("more")}
                  </Button>
                )}
              </Show>
            </Show>
          </Show>
        </div>
      </div>
    </div>
  );
}
