import type { Routine, RoutineDraft } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Input, Textarea } from "@disruptive/ui";
import { createSignal, createStore, For, Show } from "solid-js";
import { type CopySecret, hookUrl, invalid, toolLabel, tools } from "../lib/bots/routines.ts";
import { useBots } from "../lib/bots/store.ts";

type Label = TranslationKey extends infer K ? (K extends `routines.${infer T}` ? T : never) : never;
export function useLabels() {
  const i = useI18n();
  return (key: Label, params?: Record<string, string | number>) => i.t(`routines.${key}`, params);
}
/** Nome legível da ação; ferramenta fora da lista aparece com o identificador bruto. */
export function toolName(tool: string, t: ReturnType<typeof useLabels>) {
  const key = toolLabel(tool);
  return key ? t(key) : tool;
}
export const stack = { display: "grid", gap: "var(--space-3)" };
export const actions = { display: "flex", "flex-wrap": "wrap", gap: "var(--space-2)" } as const;
/**
 * Resumo de uma rotina. `technical={false}` (modo simples, spec M3-08 [3.8.3]) esconde o identificador bruto de
 * cada ação pré-aprovada; o nome legível continua.
 */
export function RoutineSummary(props: { draft: RoutineDraft; technical?: boolean | undefined }) {
  const t = useLabels();
  return (
    <div style={{ ...stack, "overflow-wrap": "anywhere" }}>
      <b>{props.draft.name}</b>
      <div>{trigger(props.draft, t)}</div>
      <div style={{ "white-space": "pre-wrap" }}>{props.draft.prompt}</div>
      <strong>{t("rules")}</strong>
      <RoutineRules draft={props.draft} technical={props.technical} />
    </div>
  );
}
/** Pré-aprovações em lista, com o aviso do que o bot pode fazer sem pedir. */
export function RoutineRules(props: { draft: RoutineDraft; technical?: boolean | undefined }) {
  const t = useLabels();
  return (
    <>
      <ul style={{ ...stack, margin: 0, "padding-inline-start": "var(--space-5)" }}>
        <For each={props.draft.preapprovals} fallback={<li>{t("none")}</li>}>
          {(r) => (
            <li>
              {t("preapproved", { tool: toolName(r.tool, t), target: r.targetPattern ?? "" })}
              <Show when={props.technical !== false}>
                {" "}
                <code class="cap">{r.tool}</code>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={props.draft.preapprovals.length}>
        <span class="cap">{t("warning")}</span>
      </Show>
    </>
  );
}
export function trigger(d: RoutineDraft, t: ReturnType<typeof useLabels>) {
  const c = d.triggerConfig;
  return [
    t(d.triggerKind),
    c.expression,
    c.timezone,
    c.repo,
    Array.isArray(c.events) ? c.events.join(", ") : "",
    c.branchFilter,
  ]
    .filter(Boolean)
    .join(" · ");
}
export function WebhookCopy(props: { routine: Routine; copy: CopySecret | undefined; onCopied: () => void }) {
  const t = useLabels(),
    bots = useBots();
  const [message, setMessage] = createSignal<"copied" | "error">();
  const url = () => hookUrl(bots?.state.origin ?? window.location.origin, props.routine);
  async function copy(secret: boolean) {
    try {
      if (secret) {
        await props.copy?.();
        props.onCopied();
      } else await navigator.clipboard.writeText(url());
      setMessage("copied");
    } catch {
      setMessage("error");
    }
  }
  return (
    <Show when={url()}>
      <div style={actions}>
        <Button variant="secondary" onClick={() => void copy(false)}>
          {t("copyUrl")}
        </Button>
        <Show when={props.copy}>
          <span class="cap">{t("secretOnce")}</span>
          <Button onClick={() => void copy(true)}>{t("copy")}</Button>
        </Show>
        <Show when={message()}>{(m) => <span role="status">{t(m())}</span>}</Show>
      </div>
    </Show>
  );
}
export function RoutineEditor(props: {
  initial?: RoutineDraft | undefined;
  busy: boolean;
  accept?: boolean;
  onSave: (draft: RoutineDraft) => void;
  onCancel: () => void;
}) {
  const t = useLabels(),
    c = props.initial?.triggerConfig;
  const [name, setName] = createSignal(props.initial?.name ?? "");
  const [prompt, setPrompt] = createSignal(props.initial?.prompt ?? "");
  const [kind, setKind] = createSignal<RoutineDraft["triggerKind"]>(props.initial?.triggerKind ?? "cron");
  const [expression, setExpression] = createSignal(String(c?.expression ?? "0 9 * * 1-5"));
  const [timezone, setZone] = createSignal(String(c?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone));
  const [repo, setRepo] = createSignal(String(c?.repo ?? ""));
  const [events, setEvents] = createSignal(Array.isArray(c?.events) ? c.events.join(", ") : "push");
  const [branch, setBranch] = createSignal(String(c?.branchFilter ?? ""));
  const [rules, update] = createStore(
    Array.from(props.initial?.preapprovals ?? [], (r) => ({ tool: r.tool, targetPattern: r.targetPattern ?? "" })),
  );
  const [error, setError] = createSignal<ReturnType<typeof invalid>>();
  function submit() {
    const triggerConfig =
      kind() === "cron"
        ? { expression: expression().trim(), timezone: timezone().trim() }
        : kind() === "github"
          ? {
              repo: repo().trim(),
              events: events()
                .split(",")
                .map((e) => e.trim()),
              ...(branch().trim() ? { branchFilter: branch().trim() } : {}),
            }
          : {};
    const draft = {
      name: name().trim(),
      prompt: prompt(),
      triggerKind: kind(),
      triggerConfig,
      preapprovals: Array.from(rules, (r) => ({ ...r })),
    };
    const problem = invalid(draft);
    setError(problem);
    if (!problem && !props.busy) props.onSave(draft);
  }
  return (
    <form
      style={stack}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Input
        label={t("name")}
        maxlength={120}
        required
        value={name()}
        onInput={(e) => setName(e.currentTarget.value)}
      />
      <label>
        {t("when")}
        <select
          class="text"
          disabled={!!props.initial}
          value={kind()}
          onChange={(e) => setKind(e.currentTarget.value as RoutineDraft["triggerKind"])}
        >
          <For each={["cron", "github", "webhook", "email"] as const}>
            {(k) => (
              <option disabled={k === "email"} value={k}>
                {t(k)}
              </option>
            )}
          </For>
        </select>
      </label>
      <Show when={kind() === "cron"}>
        <Input
          label={t("expression")}
          maxlength={160}
          value={expression()}
          onInput={(e) => setExpression(e.currentTarget.value)}
        />
        <Input label={t("timezone")} value={timezone()} onInput={(e) => setZone(e.currentTarget.value)} />
      </Show>
      <Show when={kind() === "github"}>
        <Input label={t("repo")} value={repo()} onInput={(e) => setRepo(e.currentTarget.value)} />
        <Input label={t("events")} value={events()} onInput={(e) => setEvents(e.currentTarget.value)} />
        <Input label={t("branch")} maxlength={256} value={branch()} onInput={(e) => setBranch(e.currentTarget.value)} />
      </Show>
      <Textarea
        label={t("prompt")}
        required
        maxlength={8000}
        value={prompt()}
        onInput={(e) => setPrompt(e.currentTarget.value)}
      />
      <strong>{t("rules")}</strong>
      <span class="cap">{t("warning")}</span>
      <For each={rules} fallback={<span>{t("none")}</span>}>
        {(r, i) => (
          <div style={actions}>
            <label>
              {t("tool")}
              <select
                class="text"
                value={r.tool}
                onChange={(e) => {
                  const tool = e.currentTarget.value;
                  update((d) => {
                    const row = d[i()];
                    if (row) row.tool = tool;
                  });
                }}
              >
                <For each={tools}>{(tool) => <option value={tool}>{toolName(tool, t)}</option>}</For>
              </select>
            </label>
            <Input
              label={t("target")}
              maxlength={256}
              value={r.targetPattern}
              onInput={(e) => {
                const target = e.currentTarget.value;
                update((d) => {
                  const row = d[i()];
                  if (row) row.targetPattern = target;
                });
              }}
            />
            <Button
              variant="ghost"
              onClick={() =>
                update((d) => {
                  d.splice(i(), 1);
                })
              }
            >
              {t("drop")}
            </Button>
          </div>
        )}
      </For>
      <Button
        variant="secondary"
        disabled={rules.length >= 20}
        onClick={() =>
          update((d) => {
            d.push({ tool: "git.merge_pr", targetPattern: "" });
          })
        }
      >
        {t("add")}
      </Button>
      <Show when={error()}>{(err) => <span role="alert">{t(err())}</span>}</Show>
      <div style={actions}>
        <Button type="submit" variant="primary" disabled={props.busy}>
          {t(props.accept ? "accept" : "save")}
        </Button>
        <Button variant="secondary" disabled={props.busy} onClick={props.onCancel}>
          {t("cancel")}
        </Button>
      </div>
    </form>
  );
}
