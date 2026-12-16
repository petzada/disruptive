/**
 * Seção "Skills" na tela do bot (spec M4-08 [4.8.3]): todas as skills do workspace, com o interruptor para ligar
 * ou desligar neste bot e a versão (seguir a atual ou fixar uma publicada). As skills são globais do bot: valem em
 * todos os projetos a que ele está ligado. Sem vínculo ativo com um projeto, o servidor recusa (404) e a seção diz
 * como resolver.
 *
 * Cada mudança vale na hora (sem "Salvar"), leva `Idempotency-Key` e a versão da ligação; um 409 recarrega a lista.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Badge, Button, Icon, Switch as Toggle } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from "solid-js";

import { useBotProjects } from "../../lib/bots/projects.ts";
import { type BotSkill, type Skill, type SkillApi, type SkillVersion, skillFailure } from "../../lib/bots/skills.ts";
import "./skills.css";

export interface BotSkillsProps {
  readonly botId: string;
  readonly api: SkillApi | undefined;
}

/** Uma linha: a skill do workspace e, se houver, a ligação com este bot. */
export interface BotSkillRow {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly archived: boolean;
  readonly current?: { readonly id: string; readonly number: number } | undefined;
  readonly bound?: BotSkill | undefined;
}

/** Junta as ligações do bot com as skills do workspace, em ordem por nome. Arquivadas só aparecem se ligadas. */
export function botSkillRows(bound: readonly BotSkill[], skills: readonly Skill[]): BotSkillRow[] {
  const rows = new Map<string, BotSkillRow>();
  for (const skill of skills) {
    if (skill.archivedAt !== undefined || skill.currentVersion === undefined) continue;
    rows.set(skill.id, {
      skillId: skill.id,
      name: skill.name,
      description: skill.description,
      archived: false,
      current: skill.currentVersion,
    });
  }
  for (const item of bound) {
    rows.set(item.skillId, {
      skillId: item.skillId,
      name: item.name,
      description: item.description,
      archived: item.archivedAt !== undefined,
      current: item.currentVersion,
      bound: item,
    });
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.skillId.localeCompare(b.skillId));
}

type Status = "loading" | "ready" | "unlinked" | "failed" | "offline";

export function BotSkills(props: BotSkillsProps): JSX.Element {
  const i18n = useI18n();
  const ids = createUniqueId();
  const botProjects = useBotProjects();
  const [rows, setRows] = createSignal<BotSkillRow[]>([]);
  const [status, setStatus] = createSignal<Status>("loading");
  const [busy, setBusy] = createSignal<string>();
  const [notice, setNotice] = createSignal<{ readonly key: TranslationKey; readonly danger?: boolean }>();
  const [versions, setVersions] = createSignal<Readonly<Record<string, readonly SkillVersion[]>>>({});

  const projectNames = createMemo(() =>
    (botProjects?.state.items ?? [])
      .filter((project) => project.archivedAt === undefined && project.botIds.includes(props.botId))
      .map((project) => (project.personal ? i18n.t("botProjects.personal") : project.name)),
  );

  async function load() {
    const api = props.api;
    if (api === undefined) {
      setStatus("offline");
      return;
    }
    setStatus("loading");
    try {
      const [bound, skills] = await Promise.all([api.botSkills(props.botId), api.list()]);
      setRows(botSkillRows(bound, skills));
      setStatus("ready");
    } catch (cause) {
      const failure = skillFailure(cause);
      setStatus(failure.kind === "notFound" ? "unlinked" : failure.kind === "offline" ? "offline" : "failed");
    }
  }

  onSettled(() => {
    void load();
  });

  /** As versões publicadas de uma skill, lidas na primeira vez que o seletor recebe o foco. */
  async function ensureVersions(skillId: string) {
    const api = props.api;
    if (api === undefined || versions()[skillId] !== undefined) return;
    try {
      const list = await api.versions(skillId);
      setVersions((old) => ({ ...old, [skillId]: list.filter((version) => version.state === "published") }));
    } catch {
      // Sem a lista, o seletor mostra só a opção atual.
    }
  }

  async function change(row: BotSkillRow, run: (api: SkillApi) => Promise<unknown>, done: TranslationKey) {
    const api = props.api;
    if (api === undefined || busy() !== undefined) return;
    setBusy(row.skillId);
    setNotice(undefined);
    try {
      await run(api);
      await load();
      setNotice({ key: done });
    } catch (cause) {
      const failure = skillFailure(cause);
      if (failure.kind === "conflict") {
        await load();
        setNotice({ key: row.archived ? "skills.bot.archivedConflict" : "skills.bot.changed" });
      } else if (failure.kind === "notFound") {
        await load();
        setNotice({ key: "skills.bot.gone", danger: true });
      } else
        setNotice({ key: failure.kind === "offline" ? "skills.errors.offline" : "skills.errors.save", danger: true });
    } finally {
      setBusy(undefined);
    }
  }

  const toggle = (row: BotSkillRow, enabled: boolean) => {
    const pinned = row.bound?.pinnedVersion?.id;
    void change(
      row,
      (api) =>
        api.putBotSkill(props.botId, row.skillId, {
          current: row.bound,
          enabled,
          ...(pinned === undefined ? {} : { pinnedVersionId: pinned }),
        }),
      enabled ? "skills.bot.enabled" : "skills.bot.disabled",
    );
  };

  const pin = (row: BotSkillRow, versionId: string) => {
    const bound = row.bound;
    if (bound === undefined) return;
    void change(
      row,
      (api) =>
        api.putBotSkill(props.botId, row.skillId, {
          current: bound,
          enabled: bound.enabled,
          ...(versionId === "" ? {} : { pinnedVersionId: versionId }),
        }),
      versionId === "" ? "skills.bot.following" : "skills.bot.pinned",
    );
  };

  const remove = (row: BotSkillRow) =>
    void change(row, (api) => api.removeBotSkill(props.botId, row.skillId), "skills.bot.removed");

  /** As opções do seletor: seguir a atual e cada versão publicada (a fixada aparece mesmo antes de carregar). */
  const options = (row: BotSkillRow) => {
    const loaded = versions()[row.skillId] ?? [];
    const pinned = row.bound?.pinnedVersion;
    const list = loaded.map((version) => ({ id: version.id, number: version.number }));
    if (pinned !== undefined && !list.some((version) => version.id === pinned.id)) list.push(pinned);
    return list.sort((a, b) => b.number - a.number);
  };

  const followText = (row: BotSkillRow) =>
    row.current === undefined
      ? i18n.t("skills.bot.follow")
      : i18n.t("skills.bot.followNumber", { number: row.current.number });

  return (
    <section class="fsec sk-bot" aria-labelledby={`sk-bot-title-${ids}`}>
      <h3 id={`sk-bot-title-${ids}`}>
        <Icon name="book" /> {i18n.t("skills.bot.title")}
      </h3>
      <p class="cap">
        <Show when={projectNames().length > 0} fallback={i18n.t("skills.bot.globalHelp")}>
          {i18n.t("skills.bot.projectsHelp", { projects: projectNames().join(", ") })}
        </Show>
      </p>
      <Show when={notice()}>
        {(value) => (
          <div class={["notice", { danger: value().danger === true }]} role={value().danger ? "alert" : "status"}>
            <Icon name={value().danger ? "alert-circle" : "info-circle"} />
            <span class="notice-text">{i18n.t(value().key)}</span>
          </div>
        )}
      </Show>
      <Show when={status() === "loading" && rows().length === 0}>
        <p class="cap" role="status">
          {i18n.t("skills.loading")}
        </p>
      </Show>
      <Show when={status() === "unlinked"}>
        <div class="notice warn" role="status">
          <Icon name="alert-triangle" />
          <span class="notice-text">{i18n.t("skills.bot.unlinked")}</span>
        </div>
      </Show>
      <Show when={status() === "offline"}>
        <div class="notice" role="status">
          <Icon name="plug-x" />
          <span class="notice-text">{i18n.t("skills.bot.offline")}</span>
        </div>
      </Show>
      <Show when={status() === "failed"}>
        <div class="notice danger" role="alert">
          <Icon name="alert-circle" />
          <span class="notice-text">{i18n.t("skills.errors.load")}</span>
          <Button size="sm" variant="ghost" onClick={() => void load()}>
            {i18n.t("skills.retry")}
          </Button>
        </div>
      </Show>
      <Show when={status() === "ready" && rows().length === 0}>
        <p class="cap">{i18n.t("skills.bot.empty")}</p>
      </Show>
      <Show when={rows().length > 0 && status() !== "unlinked"}>
        <ul class="sk-bot-list" aria-label={i18n.t("skills.bot.listLabel")}>
          <For each={rows()}>
            {(row) => (
              <li class="sk-bot-row" data-skill={row.skillId}>
                <div class="sk-bot-text">
                  <b class="sk-row-name">{row.name}</b>
                  <span class="cap sk-row-desc">{row.description}</span>
                  <Show when={row.archived}>
                    <Badge>{i18n.t("skills.archived")}</Badge>
                  </Show>
                </div>
                <div class="sk-bot-controls">
                  <Show when={row.bound}>
                    {(bound) => (
                      <label class="sk-bot-version">
                        <span class="visually-hidden">{i18n.t("skills.bot.versionLabel", { name: row.name })}</span>
                        <select
                          class="text"
                          value={bound().pinnedVersion?.id ?? ""}
                          disabled={busy() !== undefined}
                          onFocus={() => void ensureVersions(row.skillId)}
                          onPointerDown={() => void ensureVersions(row.skillId)}
                          onChange={(event) => pin(row, event.currentTarget.value)}
                        >
                          <option value="">{followText(row)}</option>
                          <For each={options(row)}>
                            {(version) => (
                              <option value={version.id}>
                                {i18n.t("skills.bot.pinTo", { number: version.number })}
                              </option>
                            )}
                          </For>
                        </select>
                      </label>
                    )}
                  </Show>
                  <Toggle
                    aria-label={i18n.t("skills.bot.toggleLabel", { name: row.name })}
                    checked={row.bound?.enabled === true}
                    disabled={busy() !== undefined || (row.archived && row.bound?.enabled !== true)}
                    onChange={(checked) => toggle(row, checked)}
                  />
                  <Show when={row.bound}>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="x"
                      aria-label={i18n.t("skills.bot.removeLabel", { name: row.name })}
                      disabled={busy() !== undefined}
                      onClick={() => remove(row)}
                    />
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}
