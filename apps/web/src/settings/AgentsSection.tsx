/**
 * Ajustes › Agentes e contas (screen 08, M1 part: Claude Code only; spec m1/08): the Claude Code
 * status from `providers.status`, and the defaults of new threads and agent sessions. The effort is a model
 * parameter: it shows only in Advanced mode (spec M3-08 [3.8.3]); a saved value stays as it is.
 */
import type { ClaudeStatus, EffortLevel, PermissionMode, SettingsPatch } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, Select, Switch } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createUniqueId, Match, Show, Switch as SwitchCase } from "solid-js";

import { useUiMode } from "../lib/prefs/uiMode.ts";
import { Scope, SetRow, SetSection } from "./parts.tsx";
import { ServerSettingsGate, settingError } from "./ServerSettingsGate.tsx";
import { useSettings } from "./store.ts";

/** Official install page of the Claude Code. */
export const CLAUDE_CODE_INSTALL_URL = "https://docs.claude.com/en/docs/claude-code/setup";

/** Model aliases the Claude Code takes (`--model`), plus its own default. */
const MODELS = ["default", "opus", "sonnet", "haiku"] as const;
const EFFORTS: ReadonlyArray<EffortLevel> = ["low", "medium", "high", "xhigh", "max"];
const NO_EFFORT = "none";
const COMPACT_PERCENTS = [60, 70, 75, 80, 85, 90, 95] as const;

type ClaudeState = "checking" | "failed" | "missing" | "outdated" | "signedOut" | "ok";

export function claudeState(status: ClaudeStatus | undefined, loading: boolean, failed: boolean): ClaudeState {
  if (status === undefined) return failed ? "failed" : "checking";
  if (loading) return "checking";
  if (status.outdated) return "outdated";
  if (!status.installed) return "missing";
  return status.loggedIn ? "ok" : "signedOut";
}

function ClaudeCard(): JSX.Element {
  const i18n = useI18n();
  const settings = useSettings();
  const claude = () => settings.state.providers?.claude;
  const state = () =>
    claudeState(claude(), settings.state.providersStatus === "loading", settings.state.providersStatus === "failed");
  const subtitle = () => {
    const status = claude();
    if (status === undefined) return i18n.t("settings.agents.claude.cli");
    const parts = [
      status.version === undefined ? undefined : i18n.t("settings.agents.claude.version", { version: status.version }),
      status.path,
    ].filter((part): part is string => part !== undefined);
    return parts.length === 0 ? i18n.t("settings.agents.claude.cli") : parts.join(" · ");
  };
  return (
    <section class="acard" aria-label={i18n.t("settings.agents.claude.name")}>
      <div class="acard-head">
        <span class="logo" aria-hidden="true">
          <Icon name="sparkles" />
        </span>
        <div class="meta">
          <b>{i18n.t("settings.agents.claude.name")}</b>
          <span class="cap" title={subtitle()}>
            {subtitle()}
          </span>
        </div>
        <span
          class={[
            "st",
            {
              ok: state() === "ok",
              warn: state() === "signedOut" || state() === "outdated",
              err: state() === "failed",
            },
          ]}
          role="status"
        >
          <SwitchCase>
            <Match when={state() === "ok"}>
              <Icon name="circle-check" />
              {i18n.t("settings.agents.claude.ok")}
            </Match>
            <Match when={state() === "checking"}>{i18n.t("settings.agents.claude.checking")}</Match>
            <Match when={state() !== "ok" && state() !== "checking"}>
              {i18n.t(`settings.agents.claude.${state()}` as TranslationKey)}
            </Match>
          </SwitchCase>
        </span>
        <Show when={state() === "missing"}>
          <Button
            size="sm"
            variant="secondary"
            icon="external-link"
            onClick={() => window.open(CLAUDE_CODE_INSTALL_URL, "_blank", "noopener")}
          >
            {i18n.t("settings.agents.claude.install")}
          </Button>
        </Show>
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          loading={settings.state.providersStatus === "loading"}
          disabled={settings.api === undefined}
          onClick={() => void settings.loadProviders(true)}
        >
          {i18n.t("settings.agents.claude.recheck")}
        </Button>
      </div>
      <Show when={state() !== "ok" && state() !== "checking"}>
        <div class={["notice", state() === "failed" ? "danger" : "warn"]}>
          <Icon name="alert-triangle" />
          <span class="notice-text">
            {i18n.t(`settings.agents.claude.${state()}Help` as TranslationKey, {
              version: claude()?.version ?? "",
              minVersion: claude()?.minVersion ?? "",
            })}
          </span>
        </div>
      </Show>
    </section>
  );
}

export function AgentsSection(): JSX.Element {
  const i18n = useI18n();
  const settings = useSettings();
  const uiMode = useUiMode();
  const ids = {
    model: `set-model-${createUniqueId()}`,
    effort: `set-effort-${createUniqueId()}`,
    permission: `set-perm-${createUniqueId()}`,
    compact: `set-compact-${createUniqueId()}`,
    connectors: `set-conn-${createUniqueId()}`,
  };
  const current = () => settings.state.current?.settings;
  // Options are memos: the Select picks its value again when they change identity, and a new array
  // on every settings update would make it call onChange again.
  const savedModel = createMemo(() => current()?.defaultModel);
  const modelOptions = createMemo(() => {
    const known = MODELS.map((model) => ({
      value: model,
      label: i18n.t(`settings.agents.model.${model}` as TranslationKey),
    }));
    const saved = savedModel();
    // A model saved by hand (or a full id) still shows up as itself.
    return saved === undefined || known.some((option) => option.value === saved)
      ? known
      : [...known, { value: saved, label: saved }];
  });
  const effortOptions = createMemo(() => [
    { value: NO_EFFORT, label: i18n.t("settings.agents.effort.default") },
    ...EFFORTS.map((effort) => ({
      value: effort,
      label: i18n.t(`settings.agents.effort.${effort}` as TranslationKey),
    })),
  ]);
  const permissionOptions = createMemo(
    (): ReadonlyArray<{ value: PermissionMode; label: string }> => [
      { value: "auto", label: i18n.t("thread.permission.auto") },
      { value: "bypass", label: i18n.t("thread.permission.bypass") },
    ],
  );
  const percentOptions = createMemo(() =>
    COMPACT_PERCENTS.map((percent) => ({
      value: String(percent),
      label: i18n.t("settings.agents.compact.percent", { percent }),
    })),
  );
  /** Saves only a real change (a Select may repeat its current value). */
  const change = (patch: SettingsPatch) => {
    const now = current();
    if (now === undefined) return;
    const changed = (Object.keys(patch) as Array<keyof SettingsPatch>).some((key) => patch[key] !== now[key]);
    if (changed) void settings.save(patch);
  };
  const error = (
    key:
      | "defaultModel"
      | "defaultEffort"
      | "defaultPermissionMode"
      | "autoCompact"
      | "autoCompactPercent"
      | "claudeAiConnectors",
  ) => settingError(i18n, settings.state.errors[key], key);

  return (
    <>
      <h1 class="set-title">{i18n.t("settings.agents.title")}</h1>
      <p class="muted set-lead">{i18n.t("settings.agents.intro")}</p>
      <div class="acards">
        <ClaudeCard />
      </div>

      <ServerSettingsGate>
        <SetSection title={i18n.t("settings.agents.defaults")}>
          <SetRow
            titleId={ids.model}
            title={i18n.t("settings.agents.model.label")}
            caption={i18n.t("settings.agents.model.help")}
          >
            <Select
              class="set-select"
              aria-label={i18n.t("settings.agents.model.label")}
              options={modelOptions()}
              value={current()?.defaultModel}
              error={error("defaultModel")}
              onChange={(defaultModel) => change({ defaultModel })}
            />
          </SetRow>
          <Show when={uiMode.advanced()}>
            <SetRow
              titleId={ids.effort}
              title={i18n.t("settings.agents.effort.label")}
              caption={i18n.t("settings.agents.effort.help")}
            >
              <Select
                class="set-select"
                aria-label={i18n.t("settings.agents.effort.label")}
                options={effortOptions()}
                value={current()?.defaultEffort ?? NO_EFFORT}
                error={error("defaultEffort")}
                onChange={(value) => change({ defaultEffort: value === NO_EFFORT ? null : (value as EffortLevel) })}
              />
            </SetRow>
          </Show>
          <SetRow
            titleId={ids.permission}
            title={i18n.t("settings.agents.permission.label")}
            caption={i18n.t("settings.agents.permission.help")}
          >
            <Scope
              labelledBy={ids.permission}
              options={permissionOptions()}
              value={current()?.defaultPermissionMode}
              onChange={(defaultPermissionMode) => change({ defaultPermissionMode })}
            />
          </SetRow>
        </SetSection>

        <SetSection title={i18n.t("settings.agents.sessions")}>
          <SetRow
            titleId={ids.compact}
            title={i18n.t("settings.agents.compact.label")}
            caption={i18n.t("settings.agents.compact.help")}
          >
            <div class="set-inline">
              <Show when={current()?.autoCompact === true}>
                <Select
                  class="set-select-sm"
                  aria-label={i18n.t("settings.agents.compact.percentLabel")}
                  options={percentOptions()}
                  value={String(current()?.autoCompactPercent ?? 85)}
                  error={error("autoCompactPercent")}
                  onChange={(value) => change({ autoCompactPercent: Number(value) })}
                />
              </Show>
              <Switch
                aria-label={i18n.t("settings.agents.compact.label")}
                checked={current()?.autoCompact === true}
                onChange={(autoCompact) => change({ autoCompact })}
              />
            </div>
          </SetRow>
          <SetRow
            titleId={ids.connectors}
            title={i18n.t("settings.agents.connectors.label")}
            caption={i18n.t("settings.agents.connectors.help")}
          >
            <Switch
              aria-label={i18n.t("settings.agents.connectors.label")}
              checked={current()?.claudeAiConnectors === true}
              onChange={(claudeAiConnectors) => change({ claudeAiConnectors })}
            />
          </SetRow>
          <div class={["notice", "set-notice", { warn: current()?.claudeAiConnectors === true }]}>
            <Icon name={current()?.claudeAiConnectors === true ? "alert-triangle" : "info-circle"} />
            <span class="notice-text">{i18n.t("settings.agents.connectors.cost")}</span>
          </div>
          <p class="cap set-foot">{i18n.t("settings.agents.nextSession")}</p>
        </SetSection>
      </ServerSettingsGate>
    </>
  );
}
