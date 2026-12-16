import type { Bot } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, Icon, Spinner } from "@disruptive/ui";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  useContext,
} from "solid-js";
import type { Card } from "../lib/bots/conversation.ts";
import { type BotProject, useBotProjects } from "../lib/bots/projects.ts";
import { useBotRoster } from "../lib/bots/roster.ts";
import { type Access, kinds, type Secret, type Vault } from "../lib/bots/vault.ts";
import { SetSection } from "../settings/parts.tsx";

const master = "cloudflare_master";
const empty = (): Access => ({ botIds: [], projectIds: [], ade: false, allBots: false });
type Choice = { readonly id: string; readonly name: string };
type Translate = ReturnType<typeof useI18n>["t"];
/** Bot projects from the VPS as access choices; "Pessoal" by its translated name, archived ones flagged. */
export function projectChoices(projects: readonly BotProject[], t: Translate): Choice[] {
  return projects.map((project) => {
    const name = project.personal ? t("botProjects.personal") : project.name;
    return {
      id: project.id,
      name: project.archivedAt === undefined ? name : `${name} · ${t("botProjects.page.archivedBadge")}`,
    };
  });
}
const Directory = createContext<{ bots: readonly Choice[]; projects: readonly Choice[] }>({ bots: [], projects: [] });

function AccessText(props: { access: Access }) {
  const i = useI18n();
  const directory = useContext(Directory);
  const labels = createMemo(() => {
    const a = props.access;
    const result: string[] = [];
    for (const id of a.botIds)
      result.push(i.t("vault.bot", { id: directory.bots.find((b) => b.id === id)?.name ?? id }));
    for (const id of a.projectIds)
      result.push(i.t("vault.project", { id: directory.projects.find((p) => p.id === id)?.name ?? id }));
    if (a.allBots) result.push(i.t("vault.allBots"));
    if (a.ade) result.push(i.t("vault.ade"));
    return result.join(" · ") || i.t("vault.none");
  });
  return <span>{labels()}</span>;
}

function Password(props: { capture: (input: HTMLInputElement) => void }) {
  const i = useI18n();
  let field: HTMLInputElement | undefined;
  onCleanup(() => {
    if (field) field.value = "";
  });
  return (
    <label>
      {i.t("vault.value")}
      <input
        class="text"
        type="password"
        required
        autocomplete="off"
        spellcheck={false}
        ref={(el) => {
          field = el;
          props.capture(el);
        }}
      />
    </label>
  );
}
function take(input: HTMLInputElement) {
  const value = input.value;
  input.value = "";
  return value;
}

type Request = { id: string; bot: Bot; projectId: string; offline: boolean };
function Choices(props: {
  title: string;
  items: readonly Choice[];
  selected: readonly string[];
  change: (ids: string[]) => void;
}) {
  return (
    <Show when={props.items.length}>
      <fieldset>
        <legend>{props.title}</legend>
        <For each={props.items}>
          {(entry) => (
            <label>
              <input
                type="checkbox"
                checked={props.selected.includes(entry.id)}
                onChange={(e) =>
                  props.change(
                    e.currentTarget.checked
                      ? [...props.selected, entry.id]
                      : props.selected.filter((id) => id !== entry.id),
                  )
                }
              />
              {entry.name}
            </label>
          )}
        </For>
      </fieldset>
    </Show>
  );
}

function selectedIds(selected: readonly string[], available: readonly Choice[]) {
  return selected.filter((id) => available.some((entry) => entry.id === id));
}
function KeyForm(props: {
  vault: Vault;
  items: Secret[];
  request?: Request;
  complete: (item: Secret) => void;
  cancel?: () => void;
}) {
  const i = useI18n();
  const [selected, select] = createSignal(props.request ? (props.items[0]?.id ?? "") : "");
  const [created, setCreated] = createSignal<Secret>();
  const item = createMemo(() => created() ?? props.items.find((s) => s.id === selected()));
  const [kind, setKind] = createSignal<Secret["type"] | typeof master>("api_key");
  const [name, setName] = createSignal("");
  const directory = useContext(Directory);
  const botProjects = useBotProjects();
  const projectName = (projectId: string) => {
    const project = directory.projects.find((p) => p.id === projectId);
    if (project !== undefined) return project.name;
    const known = botProjects?.byId(projectId);
    if (known === undefined) return projectId;
    return known.personal ? i.t("botProjects.personal") : known.name;
  };
  const [bots, setBots] = createSignal<string[]>(props.request ? [props.request.bot.id] : []);
  const [projects, setProjects] = createSignal<string[]>(props.request ? [props.request.projectId] : []);
  const [all, setAll] = createSignal(false);
  const [ade, setAde] = createSignal(false);
  const [confirmed, confirm] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal(false);
  let password!: HTMLInputElement;
  let sending = false;
  const reserved = () => kind() !== master && name().trim().toLowerCase() === master;
  const access = createMemo(() => {
    const old = item()?.access ?? empty();
    const botIds = props.request ? bots() : selectedIds(bots(), directory.bots);
    const projectIds = props.request ? projects() : selectedIds(projects(), directory.projects);
    return {
      botIds: Array.from(new Set([...old.botIds, ...botIds])),
      projectIds: Array.from(new Set([...old.projectIds, ...projectIds])),
      allBots: old.allBots || all(),
      ade: old.ade || ade(),
    };
  });
  const wider = () => {
    const old = item()?.access;
    const a = access();
    if (!props.request) return a.botIds.length > 0 || a.projectIds.length > 0 || a.allBots || a.ade;
    return (
      (a.ade && !old?.ade) ||
      (a.allBots && !old?.allBots) ||
      (!!old &&
        ((!old.allBots && a.botIds.some((id) => !old.botIds.includes(id))) ||
          a.projectIds.some((id) => !old.projectIds.includes(id))))
    );
  };
  const blocked = () =>
    busy() ||
    props.request?.offline ||
    (!item() && kind() !== master && (!name().trim() || reserved())) ||
    (wider() && !confirmed()) ||
    (!!props.request &&
      !(
        access().allBots ||
        access().botIds.includes(props.request.bot.id) ||
        access().projectIds.includes(props.request.projectId)
      ));
  async function save() {
    if (sending || blocked()) return;
    sending = true;
    setBusy(true);
    setError(false);
    try {
      const scope = access();
      let key = item();
      if (!key) {
        const type = kind();
        key = await props.vault.create(
          type === master ? master : name().trim(),
          type === master ? "api_key" : type,
          scope,
          take(password),
        );
        if (props.request) setCreated(key);
      }
      if (props.request) await props.vault.resolve(props.request.id, key, scope);
      props.complete(key);
    } catch {
      setError(true);
    } finally {
      sending = false;
      setBusy(false);
    }
  }
  return (
    <form
      class="vault-form"
      autocomplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) e.currentTarget.requestSubmit();
        }
      }}
    >
      <fieldset
        disabled={busy() || props.request?.offline}
        onInput={(e) => {
          if (
            e.target instanceof HTMLInputElement &&
            e.target.type === "checkbox" &&
            !e.target.hasAttribute("data-confirm")
          )
            confirm(false);
        }}
      >
        <Show when={props.request && !created()}>
          <label>
            {i.t("vault.choose")}
            <select
              class="text"
              value={selected()}
              onChange={(e) => {
                select(e.currentTarget.value);
                confirm(false);
              }}
            >
              <For each={props.items}>
                {(s) => (
                  <option value={s.id}>
                    {s.name} · {i.t(`vault.${s.type}`)}
                  </option>
                )}
              </For>
              <option value="">{i.t("vault.new")}</option>
            </select>
          </label>
        </Show>
        <Show
          when={item()}
          fallback={
            <>
              <label>
                {i.t("vault.kind")}
                <select
                  class="text"
                  value={kind()}
                  onChange={(e) => setKind(e.currentTarget.value as ReturnType<typeof kind>)}
                >
                  <For each={[...kinds, master] as const}>
                    {(type) => <option value={type}>{i.t(`vault.${type}`)}</option>}
                  </For>
                </select>
              </label>
              <Show when={kind() !== master}>
                <label>
                  {i.t("vault.name")}
                  <input class="text" required value={name()} onInput={(e) => setName(e.currentTarget.value)} />
                </label>
                <Show when={reserved()}>
                  <span role="alert">{i.t("vault.reserved")}</span>
                </Show>
              </Show>
              <Password
                capture={(el) => {
                  password = el;
                }}
              />
            </>
          }
        >
          {(key) => (
            <div>
              <b>{key().name}</b> · <AccessText access={key().access} />
            </div>
          )}
        </Show>
        <b>{i.t("vault.access")}</b>
        <Show
          when={props.request}
          fallback={
            <>
              <Choices title={i.t("vault.bots")} items={directory.bots} selected={bots()} change={setBots} />
              <Choices
                title={i.t("vault.projects")}
                items={directory.projects}
                selected={projects()}
                change={setProjects}
              />
            </>
          }
        >
          {(r) => (
            <>
              <span class="cap">{i.t("vault.scope")}</span>
              <label>
                <input
                  type="checkbox"
                  checked={bots().length > 0}
                  onChange={(e) => setBots(e.currentTarget.checked ? [r().bot.id] : [])}
                />
                {i.t("vault.bot", { id: r().bot.name })}
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={projects().length > 0}
                  onChange={(e) => setProjects(e.currentTarget.checked ? [r().projectId] : [])}
                />
                {i.t("vault.project", { id: projectName(r().projectId) })}
              </label>
            </>
          )}
        </Show>
        <label>
          <input type="checkbox" checked={all()} onChange={(e) => setAll(e.currentTarget.checked)} />
          {i.t("vault.allBots")}
        </label>
        <label>
          <input type="checkbox" checked={ade()} onChange={(e) => setAde(e.currentTarget.checked)} />
          {i.t("vault.ade")}
        </label>
        <Show when={wider()}>
          <label>
            <input
              data-confirm
              type="checkbox"
              checked={confirmed()}
              onChange={(e) => confirm(e.currentTarget.checked)}
            />
            {i.t("vault.widen")}
          </label>
        </Show>
        <Show when={error()}>
          <div class="notice danger" role="alert">
            {i.t(created() ? "vault.partial" : "vault.error")}
          </div>
        </Show>
        <div class="card-actions">
          <Button variant="primary" type="submit" loading={busy()} disabled={blocked()}>
            {i.t(!props.request ? "vault.save" : item() ? "vault.use" : "vault.saveUse")}
          </Button>
          <Show when={props.cancel}>
            <Button onClick={() => props.cancel?.()}>{i.t("settings.cancel")}</Button>
          </Show>
        </div>
      </fieldset>
    </form>
  );
}

function KeyList(props: { vault: Vault; request?: Request; done?: () => void }) {
  const i = useI18n();
  const [items, setItems] = createSignal<Secret[]>([]);
  const [status, setStatus] = createSignal<"loading" | "ready" | "failed">("loading");
  const [search, setSearch] = createSignal("");
  const [adding, setAdding] = createSignal(false);
  const [action, setAction] = createSignal<{ item: Secret; kind: "rotate" | "revoke" | "remove" }>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal(false);
  let password!: HTMLInputElement;
  let sending = false;
  async function load() {
    setStatus("loading");
    try {
      setItems(await props.vault.list());
      setStatus("ready");
    } catch {
      setStatus("failed");
    }
  }
  onSettled(() => {
    void load();
  });
  async function apply() {
    const a = action();
    if (!a || sending) return;
    sending = true;
    setBusy(true);
    setError(false);
    try {
      if (a.kind === "remove") {
        await props.vault.remove(a.item.id);
        setItems(items().filter((s) => s.id !== a.item.id));
      } else {
        const updated = await props.vault.patch(
          a.item,
          a.kind === "rotate" ? { value: take(password) } : { access: empty() },
        );
        setItems(items().map((s) => (s.id === updated.id ? updated : s)));
      }
      setAction(undefined);
    } catch {
      setError(true);
    } finally {
      sending = false;
      setBusy(false);
    }
  }
  const visible = createMemo(() => items().filter((s) => s.name.toLowerCase().includes(search().toLowerCase())));
  return (
    <Switch>
      <Match when={status() === "loading"}>
        <Spinner label={i.t("bots.approvals.loading")} />
      </Match>
      <Match when={status() === "failed"}>
        <div role="alert">
          {i.t("vault.loadError")} <Button onClick={load}>{i.t("bots.approvals.retry")}</Button>
        </div>
      </Match>
      <Match when={props.request}>
        {(r) => <KeyForm vault={props.vault} items={items()} request={r()} complete={() => props.done?.()} />}
      </Match>
      <Match when={adding()}>
        <KeyForm
          vault={props.vault}
          items={items()}
          complete={(s) => {
            setItems([s, ...items()]);
            setAdding(false);
            setSearch("");
          }}
          cancel={() => setAdding(false)}
        />
      </Match>
      <Match when={action()}>
        {(a) => (
          <form
            class="vault-form"
            onSubmit={(e) => {
              e.preventDefault();
              void apply();
            }}
          >
            <b>{i.t(`vault.${a().kind}Hint`, { name: a().item.name })}</b>
            <AccessText access={a().item.access} />
            <fieldset disabled={busy()}>
              <Show when={a().kind === "rotate"}>
                <Password
                  capture={(el) => {
                    password = el;
                  }}
                />
              </Show>
              <Show when={error()}>
                <span role="alert">{i.t("vault.error")}</span>
              </Show>
              <div class="card-actions">
                <Button type="submit" variant={a().kind === "rotate" ? "primary" : "danger"} loading={busy()}>
                  {i.t("vault.confirm")}
                </Button>
                <Button onClick={() => setAction(undefined)}>{i.t("settings.cancel")}</Button>
              </div>
            </fieldset>
          </form>
        )}
      </Match>
      <Match when={status() === "ready"}>
        <div class="vault-bar">
          <input
            class="text"
            type="search"
            aria-label={i.t("vault.search")}
            placeholder={i.t("vault.search")}
            value={search()}
            onInput={(e) => setSearch(e.currentTarget.value)}
          />
          <Button icon="plus" onClick={() => setAdding(true)}>
            {i.t("vault.add")}
          </Button>
        </div>
        <table class="vault-table">
          <thead>
            <tr>
              <For each={["name", "kind", "access", "actions"] as const}>
                {(key) => <th scope="col">{i.t(`vault.${key}`)}</th>}
              </For>
            </tr>
          </thead>
          <tbody>
            <For each={visible()}>
              {(s) => (
                <tr>
                  <th scope="row" class="mono">
                    {s.name}
                  </th>
                  <td>{i.t(`vault.${s.name.toLowerCase() === master ? master : s.type}`)}</td>
                  <td>
                    <AccessText access={s.access} />
                  </td>
                  <td>
                    <For each={["rotate", "revoke", "remove"] as const}>
                      {(kind) => (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`${i.t(`vault.${kind}`)} ${s.name}`}
                          onClick={() => {
                            setError(false);
                            setAction({ item: s, kind });
                          }}
                        >
                          {i.t(`vault.${kind}`)}
                        </Button>
                      )}
                    </For>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <Show when={!visible().length}>
          <p role="status">{i.t("vault.empty")}</p>
        </Show>
      </Match>
    </Switch>
  );
}

/**
 * Ajustes › Chaves, vault part. The project choices are the bot projects of the VPS (`GET /projects`, spec
 * M3-04), not the ADE projects of this computer; `projects` only overrides them in tests and the gallery.
 */
export function VaultSection(props: { vault: Vault; projects?: readonly Choice[] | undefined }) {
  const i = useI18n();
  const roster = useBotRoster();
  const botProjects = useBotProjects();
  const choices = createMemo(() => props.projects ?? projectChoices(botProjects?.state.items ?? [], i.t));
  const directory = {
    get bots() {
      return roster?.state.items ?? [];
    },
    get projects() {
      return choices();
    },
  };
  return (
    <SetSection title={i.t("vault.title")}>
      <p class="muted">{i.t("vault.intro")}</p>
      <Directory value={directory}>
        <KeyList vault={props.vault} />
      </Directory>
    </SetSection>
  );
}
export function KeyCard(props: {
  card: Card;
  bot: Bot;
  projectId: string | undefined;
  vault: Vault | undefined;
  offline: boolean;
  resolved: () => void;
}) {
  const i = useI18n();
  const pending = () => props.card.state === "pending";
  const [missing, setMissing] = createSignal<Awaited<ReturnType<Vault["missing"]>>>([]);
  // A request names a run, not a provider. Never select or grant a secret from a suggestion.
  createEffect(
    () => (pending() && !props.offline && props.vault ? { vault: props.vault, id: props.bot.id } : undefined),
    (target) => {
      let current = true;
      setMissing([]);
      if (target)
        void target.vault.missing(target.id).then((items) => {
          if (current) setMissing(items);
        });
      return () => {
        current = false;
      };
    },
  );
  return (
    <section class={["card", "approval", { resolved: !pending() }]}>
      <div class="card-head">
        <Icon name="key" />
        <b>{i.t("vault.request", { bot: props.bot.name })}</b>
      </div>
      <div class="card-body">
        <Show when={pending()}>
          <For each={missing()}>{(provider) => <p>{i.t(`connections.suggest.${provider}`)}</p>}</For>
        </Show>
        <Switch>
          <Match when={!pending()}>
            <span role="status">{i.t(props.card.state === "resolved" ? "vault.done" : "vault.closed")}</span>
          </Match>
          <Match when={!props.projectId || !props.vault}>{i.t("settings.keys.desktopOnly")}</Match>
          <Match when={props.vault}>
            {(vault) => (
              <KeyList
                vault={vault()}
                request={{
                  id: props.card.id,
                  bot: props.bot,
                  projectId: props.projectId ?? "",
                  offline: props.offline,
                }}
                done={props.resolved}
              />
            )}
          </Match>
        </Switch>
      </div>
    </section>
  );
}
