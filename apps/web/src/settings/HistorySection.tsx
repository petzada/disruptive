import type { AuditItem, AuditResult, UsageCurrencyTotal } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button } from "@disruptive/ui";
import { createEffect, createMemo, createStore, For, Match, onCleanup, onSettled, Show, Switch } from "solid-js";
import type { BotsApiTransport } from "../lib/bots/api.ts";
import { useBotRoster } from "../lib/bots/roster.ts";
import { useBots } from "../lib/bots/store.ts";
import { useUiMode } from "../lib/prefs/uiMode.ts";
import { createHistory, period, type Report } from "./history.ts";
import "./history.css";

const results: AuditResult[] = ["allowed", "denied", "succeeded", "failed", "blocked"];
function Costs(props: { costs: readonly UsageCurrencyTotal[]; unknown: boolean }) {
  const i = useI18n();
  return (
    <div class="history-costs">
      <For each={props.costs}>
        {(cost) => (
          <strong>
            {new Intl.NumberFormat(i.locale(), {
              style: "currency",
              currency: cost.currency,
              maximumFractionDigits: 6,
            }).format(cost.amount as `${number}`)}
          </strong>
        )}
      </For>
      <Show when={props.unknown}>
        <span>{i.t("history.unknown")}</span>
      </Show>
    </div>
  );
}

/**
 * Uso e custo / Auditoria. No modo simples (spec M3-08 [3.8.3]), o detalhe de um registro de auditoria esconde o
 * identificador, a sequência e os hashes da cadeia; o Avançado mostra tudo.
 */
export function HistorySection(props: { report: Report; send?: BotsApiTransport }) {
  const i = useI18n();
  const uiMode = useUiMode();
  const roster = useBotRoster();
  const bots = useBots();
  const history = createHistory(props.report, props.send ?? bots?.native?.api);
  const state = history.state;
  const [filters, setFilters] = createStore({ days: 30, botId: "", actorId: "", action: "", result: "" });
  const botName = (id: string) => roster?.byId(id)?.name ?? id;
  const botIds = createMemo(() =>
    Array.from(
      new Set([
        ...(roster?.state.items ?? []).map((bot) => bot.id),
        ...(state.totals?.byBot ?? []).map((bot) => bot.botId),
        ...(filters.botId ? [filters.botId] : []),
      ]),
    ),
  );
  const resultLabel = (value: AuditResult) => i.t(`history.${value === "failed" ? "failedResult" : value}`);
  const refresh = () =>
    void history.refresh(
      props.report === "usage"
        ? { ...period(filters.days), botId: filters.botId }
        : { actorId: filters.actorId, action: filters.action, result: filters.result },
    );
  let trigger: HTMLButtonElement | undefined;
  let back: HTMLButtonElement | undefined;
  function close() {
    history.select();
    queueMicrotask(() => trigger?.focus());
  }
  function open(item: AuditItem, button: HTMLButtonElement) {
    trigger = button;
    history.select(item);
    queueMicrotask(() => back?.focus());
  }
  const onEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape" && state.selected) {
      event.preventDefault();
      close();
    }
  };
  createEffect(() => bots?.state.deviceId, refresh);
  onSettled(() => {
    window.addEventListener("keydown", onEscape, true);
  });
  onCleanup(() => {
    history.dispose();
    window.removeEventListener("keydown", onEscape, true);
  });
  return (
    <section class="history">
      <h1 class="set-title">{i.t(`history.${props.report}`)}</h1>
      <p class="set-lead">{i.t(`history.${props.report}Lead`)}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          refresh();
        }}
      >
        <Show
          when={props.report === "usage"}
          fallback={
            <>
              <label>
                {i.t("history.actor")}
                <input
                  name="actorId"
                  maxlength={128}
                  pattern="[A-Za-z0-9._:\-]{1,128}"
                  value={filters.actorId}
                  onInput={(e) =>
                    setFilters((d) => {
                      d.actorId = e.currentTarget.value;
                    })
                  }
                />
              </label>
              <label>
                {i.t("history.action")}
                <input
                  name="action"
                  maxlength={64}
                  pattern="[a-z][a-z0-9_\-]*(\.[a-z][a-z0-9_\-]*)+"
                  value={filters.action}
                  onInput={(e) =>
                    setFilters((d) => {
                      d.action = e.currentTarget.value;
                    })
                  }
                />
              </label>
              <label>
                {i.t("history.result")}
                <select
                  name="result"
                  onChange={(e) =>
                    setFilters((d) => {
                      d.result = e.currentTarget.value;
                    })
                  }
                >
                  <option value="">{i.t("history.all")}</option>
                  <For each={results}>{(value) => <option value={value}>{resultLabel(value)}</option>}</For>
                </select>
              </label>
            </>
          }
        >
          <label>
            {i.t("history.period")}
            <select
              name="days"
              onChange={(e) =>
                setFilters((d) => {
                  d.days = Number(e.currentTarget.value);
                })
              }
            >
              <For each={[7, 30, 90]}>
                {(days) => (
                  <option value={days} selected={filters.days === days}>
                    {i.t("history.days", { days: i.format.number(days) })}
                  </option>
                )}
              </For>
            </select>
          </label>
          <label>
            {i.t("history.bot")}
            <select
              name="botId"
              onChange={(e) =>
                setFilters((d) => {
                  d.botId = e.currentTarget.value;
                })
              }
            >
              <option value="">{i.t("history.all")}</option>
              <For each={botIds()}>
                {(id) => (
                  <option value={id} selected={filters.botId === id}>
                    {botName(id)}
                  </option>
                )}
              </For>
            </select>
          </label>
        </Show>
        <Button type="submit" variant="secondary">
          {i.t("history.apply")}
        </Button>
      </form>
      <Show when={props.report === "audit"}>
        <Switch fallback={<p role="status">{i.t("history.checking")}</p>}>
          <Match when={state.chainFailed}>
            <p role="alert">{i.t("history.unverified")}</p>
          </Match>
          <Match when={state.chain}>
            {(chain) => (
              <Show
                when={chain().ok}
                fallback={
                  <p role="alert">
                    <strong>{i.t("history.invalid")}</strong>{" "}
                    <Show when={chain().firstInvalidSeq}>
                      {(seq) => i.t("history.broken", { seq: i.format.number(seq()) })}
                    </Show>{" "}
                    <Show when={chain().reason}>
                      {(reason) => i.t(`history.${reason() === "hash" ? "hashMismatch" : reason()}`)}
                    </Show>
                  </p>
                }
              >
                <p role="status">{i.t("history.valid", { checked: i.format.number(chain().checked) })}</p>
              </Show>
            )}
          </Match>
        </Switch>
      </Show>
      <Show when={state.usage.length > 0 && state.totals}>
        {(totals) => (
          <>
            <Costs costs={totals().byCurrency} unknown={totals().hasUnknownCost} />
            <table>
              <caption>{i.t("history.byBot")}</caption>
              <thead>
                <tr>
                  <th>{i.t("history.bot")}</th>
                  <th>{i.t("history.cost")}</th>
                  <th>{i.t("history.input")}</th>
                  <th>{i.t("history.output")}</th>
                </tr>
              </thead>
              <tbody>
                <For each={totals().byBot}>
                  {(row) => (
                    <tr>
                      <th scope="row">{botName(row.botId)}</th>
                      <td>
                        <Costs costs={row.costs} unknown={row.hasUnknownCost} />
                      </td>
                      <td>{i.format.number(row.inputTokens)}</td>
                      <td>{i.format.number(row.outputTokens)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
            <table>
              <caption>{i.t("history.byModel")}</caption>
              <thead>
                <tr>
                  <th>{i.t("history.bot")}</th>
                  <th>{i.t("history.model")}</th>
                  <th>{i.t("history.cost")}</th>
                  <th>{i.t("history.input")}</th>
                  <th>{i.t("history.output")}</th>
                </tr>
              </thead>
              <tbody>
                <For each={state.usage}>
                  {(row) => (
                    <tr>
                      <th scope="row">{botName(row.botId)}</th>
                      <td>{row.model}</td>
                      <td>
                        <Costs
                          costs={
                            row.amount !== null && row.currency !== null
                              ? [{ amount: row.amount, currency: row.currency }]
                              : []
                          }
                          unknown={row.amount === null || row.currency === null}
                        />
                      </td>
                      <td>{i.format.number(row.inputTokens)}</td>
                      <td>{i.format.number(row.outputTokens)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </>
        )}
      </Show>
      <Show when={state.events.length > 0}>
        <div class="history-events">
          <table>
            <thead>
              <tr>
                <th>{i.t("history.when")}</th>
                <th>{i.t("history.actor")}</th>
                <th>{i.t("history.action")}</th>
                <Show when={!state.selected}>
                  <th>{i.t("history.target")}</th>
                  <th>{i.t("history.result")}</th>
                </Show>
              </tr>
            </thead>
            <tbody>
              <For each={state.events}>
                {(row) => (
                  <tr aria-current={state.selected?.id === row.id ? "true" : undefined}>
                    <td>{i.format.dateTime(new Date(row.createdAt))}</td>
                    <td>{row.actorId}</td>
                    <td>
                      <button type="button" class="history-open" onClick={(e) => open(row, e.currentTarget)}>
                        {row.action}
                      </button>
                    </td>
                    <Show when={!state.selected}>
                      <td>{row.target}</td>
                      <td data-result={row.result}>{resultLabel(row.result)}</td>
                    </Show>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
          <Show when={state.selected}>
            {(item) => (
              <aside>
                <button
                  type="button"
                  class="history-open"
                  ref={(el) => {
                    back = el;
                  }}
                  onClick={close}
                >
                  {i.t("history.back")}
                </button>
                <h2>{i.t("history.detail")}</h2>
                <dl>
                  <dt>{i.t("history.result")}</dt>
                  <dd data-result={item().result}>{resultLabel(item().result)}</dd>
                  <dt>{i.t("history.action")}</dt>
                  <dd>{item().action}</dd>
                  <dt>{i.t("history.target")}</dt>
                  <dd>{item().target}</dd>
                  <dt>{i.t("history.purpose")}</dt>
                  <dd>{item().purpose}</dd>
                  <dt>{i.t("history.when")}</dt>
                  <dd>{i.format.dateTime(new Date(item().createdAt))}</dd>
                  <dt>{i.t("history.actorType")}</dt>
                  <dd>{i.t(`history.${item().actorType}`)}</dd>
                  <dt>{i.t("history.actor")}</dt>
                  <dd>{item().actorId}</dd>
                  <Show when={item().botId}>
                    {(id) => (
                      <>
                        <dt>{i.t("history.bot")}</dt>
                        <dd>{botName(id())}</dd>
                      </>
                    )}
                  </Show>
                  <Show when={uiMode.advanced()}>
                    <dt>{i.t("history.id")}</dt>
                    <dd>{item().id}</dd>
                    <dt>{i.t("history.seq")}</dt>
                    <dd>{i.format.number(item().seq)}</dd>
                    <dt>{i.t("history.hash")}</dt>
                    <dd>
                      <code>{item().hash}</code>
                    </dd>
                    <dt>{i.t("history.previousHash")}</dt>
                    <dd>
                      <code>{item().previousHash}</code>
                    </dd>
                  </Show>
                </dl>
                <Show when={!uiMode.advanced()}>
                  <p class="cap ui-mode-hint">{i.t("uiMode.auditHint")}</p>
                </Show>
              </aside>
            )}
          </Show>
        </div>
      </Show>
      <Switch>
        <Match when={state.busy}>
          <p role="status">{i.t("history.loading")}</p>
        </Match>
        <Match when={state.failed}>
          <p role="alert">{i.t("history.failed")}</p>
          <Button onClick={() => (state.next ? history.more() : refresh())}>{i.t("history.retry")}</Button>
        </Match>
        <Match when={state.next}>
          <Button onClick={() => history.more()}>{i.t("history.more")}</Button>
        </Match>
        <Match when={!state.events.length && !state.usage.length}>
          <p role="status">{i.t("history.empty")}</p>
        </Match>
      </Switch>
    </section>
  );
}
