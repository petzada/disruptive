/**
 * Bot creation and edition tab (issue #169, spec M2-05, screen 03):
 * - 6 templates + "Do zero" (on creation; larger cards on first bot, compact strip afterwards)
 * - Live BotFace preview (64px + sidebar preview + model summary)
 * - Name up to 40 chars, role/description, instructions (grows up to 16 lines), primary model,
 *   optional fallback with explicit & separate pay-per-use API authorization (unchecked by default)
 * - Working folder restricted to the bot's isolated volume (`/home/bot`, no host folder picker)
 * - No spending cap
 * - Appearance conflict shown as non-blocking warning with confirmation before submit
 * - Duplicate name (409) and VPS offline preserve the whole form; provisioning failure shows
 *   "Tentar de novo" without losing configuration.
 * - Simple mode (spec M3-08 [3.8.3]) hides the fallback model, the bot folder and the Git permissions. It is
 *   only visual: hidden values stay in the form state and go to the server exactly as in Advanced mode.
 */

import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  type BotBrain,
  type BotCreateRequest,
  type BotGitPermissions,
  type BotGitPermissionsPatch,
  type BotPatchRequest,
} from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import {
  BOT_ACCESSORIES,
  BOT_COLORS,
  type BotAccessory,
  type BotColor,
  BotFace,
  Button,
  Checkbox,
  Dialog,
  Icon,
  Input,
  Select,
  type SelectOption,
  Textarea,
} from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import {
  type Bot,
  type BotCreated,
  type BotMutationResult,
  type BotsApi,
  type BotVpsConnectionState,
  botPresence,
  botVolumePath,
  generateIdempotencyKey,
} from "../lib/bots/index.ts";
import { useUiMode } from "../lib/prefs/uiMode.ts";
import { SimpleModeHint, UiModeSwitch } from "../shell/UiModeSwitch.tsx";
import {
  BOT_MODEL_OPTIONS,
  BOT_TEMPLATES,
  type BotTemplate,
  type BotTemplateId,
  DEFAULT_BRAIN,
  decodeBrainOption,
  encodeBrainOption,
  findFaceConflict,
  formatBrainLabel,
  formatModelName,
  NO_FALLBACK_VALUE,
  retiredModels,
  usedBotColors,
} from "./catalog.ts";

export interface BotFormProps {
  readonly permissionApi?: Pick<BotsApi, "permissions" | "patchPermissions"> | undefined;
  readonly mode: "create" | "edit";
  readonly bot?: Bot | undefined;
  readonly existingBots: readonly Bot[];
  readonly connection: BotVpsConnectionState;
  readonly firstTime?: boolean | undefined;
  readonly initialTemplateId?: BotTemplateId | undefined;
  /** Used in the dev gallery to showcase static states. */
  readonly initialSubmitting?: boolean | undefined;
  readonly initialNameError?: string | undefined;
  readonly initialFormError?: string | undefined;
  readonly initialProvisionFailedBot?: Bot | undefined;
  readonly onSubmitCreate?: ((input: BotCreateRequest) => Promise<BotMutationResult<BotCreated>>) | undefined;
  readonly onSubmitUpdate?: ((botId: string, patch: BotPatchRequest) => Promise<BotMutationResult<Bot>>) | undefined;
  readonly onRetryProvision?: ((botId: string) => Promise<BotMutationResult<Bot>>) | undefined;
  readonly onOpenDm?: ((botId: string, conversationId?: string) => void) | undefined;
  readonly onCancel?: (() => void) | undefined;
  /**
   * Sections that act on their own, outside the form (no Save): the bot's skills on the edit screen (spec M4-08).
   * Rendered below the form, in the same column.
   */
  readonly after?: JSX.Element | undefined;
}

function radioKeyIndex(event: KeyboardEvent, current: number, length: number): number | undefined {
  if (length <= 0) return undefined;
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
      return (current + 1) % length;
    case "ArrowLeft":
    case "ArrowUp":
      return (current - 1 + length) % length;
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return undefined;
  }
}

export function BotForm(props: BotFormProps): JSX.Element {
  const i18n = useI18n();
  const uiMode = useUiMode();
  const ids = createUniqueId();
  const initialBot = props.mode === "edit" ? props.bot : undefined;
  const isFirstTime = createMemo(() => props.mode === "create" && (props.firstTime ?? props.existingBots.length === 0));

  const templateDefaults = (tpl: BotTemplate) => {
    if (tpl.blank === true) {
      return {
        color: tpl.color,
        accessory: tpl.accessory,
        name: "",
        description: "",
        instructions: "",
        brain: tpl.brain,
      };
    }
    return {
      color: tpl.color,
      accessory: tpl.accessory,
      name: i18n.t(`bots.templates.${tpl.id}.defaultName` as TranslationKey),
      description: i18n.t(`bots.templates.${tpl.id}.defaultDescription` as TranslationKey),
      instructions: i18n.t(`bots.templates.${tpl.id}.defaultInstructions` as TranslationKey),
      brain: tpl.brain,
    };
  };

  const startTemplate =
    props.mode === "create" && props.initialTemplateId !== undefined
      ? BOT_TEMPLATES.find((item) => item.id === props.initialTemplateId)
      : undefined;
  const seeded = startTemplate === undefined ? undefined : templateDefaults(startTemplate);

  const [selectedTemplate, setSelectedTemplate] = createSignal<BotTemplateId | undefined>(startTemplate?.id);
  const [formVisible, setFormVisible] = createSignal(
    props.mode === "edit" || !isFirstTime() || startTemplate !== undefined,
  );

  const [color, setColor] = createSignal<BotColor>(
    (initialBot?.face.color as BotColor | undefined) ?? seeded?.color ?? "teal",
  );
  const [accessory, setAccessory] = createSignal<BotAccessory>(
    (initialBot?.face.accessory as BotAccessory | undefined) ?? seeded?.accessory ?? "dish",
  );
  const [name, setName] = createSignal(initialBot?.name ?? seeded?.name ?? "");
  const [description, setDescription] = createSignal(initialBot?.description ?? seeded?.description ?? "");
  const [instructions, setInstructions] = createSignal(initialBot?.instructions ?? seeded?.instructions ?? "");
  // A retired model (issue #348) already runs on its successor: the form starts on the successor, with a notice,
  // so saving records the switch. Nothing changes on the server until the owner saves.
  const retired = initialBot === undefined ? {} : retiredModels(initialBot);
  const [brainValue, setBrainValue] = createSignal(
    encodeBrainOption(retired.brain?.to ?? initialBot?.brain ?? seeded?.brain ?? DEFAULT_BRAIN),
  );
  const [fallbackValue, setFallbackValue] = createSignal(
    initialBot?.fallback === undefined
      ? NO_FALLBACK_VALUE
      : encodeBrainOption(retired.fallback?.to ?? initialBot.fallback),
  );
  // Explicitly unchecked by default for any new fallback selection (docs/contracts/bots-rpc.md).
  const [fallbackAuthorized, setFallbackAuthorized] = createSignal(initialBot?.fallback?.authorized === true);

  const [submitting, setSubmitting] = createSignal(props.initialSubmitting === true);
  const [retryingProvision, setRetryingProvision] = createSignal(false);
  const [nameError, setNameError] = createSignal<string | undefined>(props.initialNameError);
  const [formError, setFormError] = createSignal<string | undefined>(props.initialFormError);
  const [provisionFailedBot, setProvisionFailedBot] = createSignal<Bot | undefined>(
    props.initialProvisionFailedBot ?? (initialBot?.status === "failed" ? initialBot : undefined),
  );
  const [provisionConversationId, setProvisionConversationId] = createSignal<string | undefined>(undefined);
  const [confirmConflictOpen, setConfirmConflictOpen] = createSignal(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = createSignal(false);
  const [dirty, setDirty] = createSignal(false);

  const permissionKeys = ["gitRead", "gitWrite", "allowMerge", "allowDeploy"] as const;
  const [permissions, setPermissions] = createSignal<BotGitPermissions>();
  const [loadFailed, setLoadFailed] = createSignal(false);
  let original: BotGitPermissions | undefined;
  async function loadPermissions() {
    if (!initialBot || !props.permissionApi) return;
    setLoadFailed(false);
    try {
      original = await props.permissionApi.permissions(initialBot.id);
      setPermissions(original);
    } catch {
      setLoadFailed(true);
    }
  }
  void loadPermissions();
  function changePermission(key: (typeof permissionKeys)[number], checked: boolean) {
    setPermissions(
      (current) =>
        current && { ...current, [key]: checked, ...(key === "gitRead" && !checked ? { gitWrite: false } : {}) },
    );
    setDirty(true);
  }

  const templateButtons: Array<HTMLButtonElement | undefined> = [];
  const swatchButtons: Array<HTMLButtonElement | undefined> = [];
  const accessoryButtons: Array<HTMLButtonElement | undefined> = [];

  const takenColors = createMemo(() => usedBotColors(props.existingBots, initialBot?.id));
  const faceConflict = createMemo(() =>
    findFaceConflict(props.existingBots, { color: color(), accessory: accessory() }, initialBot?.id),
  );

  const primaryBrain = createMemo((): BotBrain => decodeBrainOption(brainValue()) ?? DEFAULT_BRAIN);
  const fallbackBrain = createMemo((): BotBrain | undefined =>
    fallbackValue() === NO_FALLBACK_VALUE ? undefined : decodeBrainOption(fallbackValue()),
  );

  const primaryOptions = createMemo((): SelectOption[] => {
    const base = BOT_MODEL_OPTIONS.map(
      (item): SelectOption => ({
        value: encodeBrainOption({ kind: item.kind, model: item.model }),
        label: item.label,
        icon: item.icon,
        detail: i18n.t(`bots.brains.${item.kind}` as TranslationKey),
      }),
    );
    const current = brainValue();
    if (!base.some((item) => item.value === current)) {
      const decoded = decodeBrainOption(current);
      if (decoded !== undefined) {
        base.unshift({ value: current, label: formatBrainLabel(decoded), icon: "sparkles" });
      }
    }
    return base;
  });

  const fallbackOptions = createMemo((): SelectOption[] => [
    { value: NO_FALLBACK_VALUE, label: i18n.t("bots.brains.none") },
    ...primaryOptions(),
  ]);

  const previewName = createMemo(() => name().trim());
  const previewState = createMemo(() => {
    const failed = provisionFailedBot();
    if (failed !== undefined) return botPresence(failed.status);
    if (initialBot !== undefined) return botPresence(initialBot.status);
    return "free";
  });
  const volumePath = createMemo(() => botVolumePath(name()));

  const applyTemplate = (tpl: BotTemplate) => {
    const defaults = templateDefaults(tpl);
    setSelectedTemplate(tpl.id);
    setColor(defaults.color);
    setAccessory(defaults.accessory);
    setName(defaults.name);
    setDescription(defaults.description);
    setInstructions(defaults.instructions);
    setBrainValue(encodeBrainOption(defaults.brain));
    setFallbackValue(NO_FALLBACK_VALUE);
    setFallbackAuthorized(false);
    setNameError(undefined);
    setFormError(undefined);
    setFormVisible(true);
    setDirty(true);
  };

  const handleFallbackChange = (next: string) => {
    setFallbackValue(next);
    // Reset explicit authorization whenever fallback is cleared or switched to a different model.
    setFallbackAuthorized(false);
    setDirty(true);
  };

  const executeSubmit = async () => {
    const trimmedName = name().trim();
    if (trimmedName.length === 0) {
      setNameError(i18n.t("bots.form.nameEmpty"));
      return;
    }

    setNameError(undefined);
    setFormError(undefined);

    if (props.connection === "offline") {
      setFormError(i18n.t("bots.form.vpsOffline"));
      return;
    }

    const brain = primaryBrain();
    const fallback = fallbackBrain();

    setSubmitting(true);
    try {
      if (props.mode === "create") {
        if (props.onSubmitCreate === undefined) return;
        const payload: BotCreateRequest = {
          name: trimmedName,
          face: { color: color(), accessory: accessory() },
          description: description().trim(),
          instructions: instructions(),
          brain,
          ...(fallback === undefined
            ? {}
            : { fallback: { kind: fallback.kind, model: fallback.model, authorized: fallbackAuthorized() } }),
        };
        const result = await props.onSubmitCreate(payload);
        if (!result.ok) {
          if (result.error.code === "conflict") {
            setNameError(i18n.t("bots.form.nameDuplicate", { name: trimmedName }));
          } else if (
            result.error.code === "unavailable" ||
            result.error.code === "network" ||
            result.error.code === "not_paired"
          ) {
            setFormError(i18n.t("bots.form.vpsOffline"));
          } else {
            setFormError(i18n.t("bots.form.saveFailed"));
          }
          return;
        }
        setDirty(false);
        if (result.data.status === "failed") {
          setProvisionFailedBot({
            id: result.data.id,
            name: result.data.name,
            face: result.data.face,
            description: result.data.description,
            instructions: result.data.instructions,
            brain: result.data.brain,
            ...(result.data.fallback === undefined ? {} : { fallback: result.data.fallback }),
            status: result.data.status,
          });
          setProvisionConversationId(result.data.conversationId);
          return;
        }
        props.onOpenDm?.(result.data.id, result.data.conversationId);
        return;
      }

      if (initialBot === undefined || props.onSubmitUpdate === undefined) return;
      const patch: BotPatchRequest = {
        name: trimmedName,
        face: { color: color(), accessory: accessory() },
        description: description().trim(),
        instructions: instructions(),
        brain,
        fallback:
          fallback === undefined
            ? null
            : { kind: fallback.kind, model: fallback.model, authorized: fallbackAuthorized() },
      };
      const result = await props.onSubmitUpdate(initialBot.id, patch);
      if (!result.ok) {
        if (result.error.code === "conflict") {
          setNameError(i18n.t("bots.form.nameDuplicate", { name: trimmedName }));
        } else if (
          result.error.code === "unavailable" ||
          result.error.code === "network" ||
          result.error.code === "not_paired"
        ) {
          setFormError(i18n.t("bots.form.vpsOffline"));
        } else {
          setFormError(i18n.t("bots.form.saveFailed"));
        }
        return;
      }
      const current = permissions();
      if (original && current && props.permissionApi) {
        const changes: BotGitPermissionsPatch = Object.fromEntries(
          permissionKeys.filter((key) => original?.[key] !== current[key]).map((key) => [key, current[key]]),
        );
        if (Object.keys(changes).length) {
          try {
            original = await props.permissionApi.patchPermissions(initialBot.id, changes, generateIdempotencyKey());
            setPermissions(original);
          } catch {
            setFormError(i18n.t("bots.form.git.saveFailed"));
            return;
          }
        }
      }
      setDirty(false);
      props.onOpenDm?.(result.data.id);
    } finally {
      setSubmitting(false);
    }
  };

  const requestSubmit = () => {
    if (submitting()) return;
    const trimmedName = name().trim();
    if (trimmedName.length === 0) {
      setNameError(i18n.t("bots.form.nameEmpty"));
      return;
    }
    if (faceConflict() !== undefined) {
      setConfirmConflictOpen(true);
      return;
    }
    void executeSubmit();
  };

  const handleRetryProvision = async () => {
    const failed = provisionFailedBot();
    if (failed === undefined || props.onRetryProvision === undefined || retryingProvision()) return;
    setRetryingProvision(true);
    setFormError(undefined);
    try {
      const result = await props.onRetryProvision(failed.id);
      if (!result.ok) {
        if (result.error.code === "unavailable" || result.error.code === "network") {
          setFormError(i18n.t("bots.form.vpsOffline"));
        }
        return;
      }
      if (result.data.status !== "failed") {
        setProvisionFailedBot(undefined);
        props.onOpenDm?.(result.data.id, provisionConversationId());
      } else {
        setProvisionFailedBot(result.data);
      }
    } finally {
      setRetryingProvision(false);
    }
  };

  const handleCancel = () => {
    if (dirty()) {
      setConfirmDiscardOpen(true);
      return;
    }
    props.onCancel?.();
  };

  const onWindowKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && formVisible()) {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".botform-page") !== null) {
        event.preventDefault();
        requestSubmit();
      }
    }
  };
  window.addEventListener("keydown", onWindowKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onWindowKeyDown));

  const title = createMemo(() => {
    if (props.mode === "edit") return i18n.t("bots.form.editTitle", { name: initialBot?.name ?? "" });
    return isFirstTime() ? i18n.t("bots.form.firstTitle") : i18n.t("bots.form.createTitle");
  });

  const subtitle = createMemo(() => {
    if (props.mode === "edit") return i18n.t("bots.form.editSubtitle");
    return isFirstTime() ? i18n.t("bots.form.firstSubtitle") : i18n.t("bots.form.createSubtitle");
  });

  return (
    <div class="botform-page scroll">
      <div class="form-head">
        <div class="form-head-row">
          <h1>{title()}</h1>
          <UiModeSwitch />
        </div>
        <p class="cap form-sub">{subtitle()}</p>

        <Show when={props.mode === "create"}>
          <div
            class={["tpls", { compact: formVisible() }]}
            role="radiogroup"
            aria-label={i18n.t("bots.templates.groupLabel")}
          >
            <For each={BOT_TEMPLATES}>
              {(tpl, index) => {
                const checked = () => selectedTemplate() === tpl.id;
                const isFocusable = () =>
                  selectedTemplate() === undefined ? index() === 0 : selectedTemplate() === tpl.id;
                return (
                  // biome-ignore lint/a11y/useSemanticElements: custom button radio group per design/guide-modelo.html
                  <button
                    ref={(el) => {
                      templateButtons[index()] = el;
                    }}
                    type="button"
                    role="radio"
                    class={["tpl", { blank: tpl.blank === true }]}
                    aria-checked={checked() ? "true" : "false"}
                    tabindex={isFocusable() ? 0 : -1}
                    disabled={submitting()}
                    data-template-id={tpl.id}
                    onClick={() => applyTemplate(tpl)}
                    onKeyDown={(event) => {
                      const next = radioKeyIndex(event, index(), BOT_TEMPLATES.length);
                      if (next === undefined) return;
                      event.preventDefault();
                      const picked = BOT_TEMPLATES[next];
                      if (picked !== undefined) {
                        applyTemplate(picked);
                        templateButtons[next]?.focus();
                      }
                    }}
                  >
                    <Show
                      when={tpl.blank !== true}
                      fallback={
                        <span class="ico" aria-hidden="true">
                          <Icon name="plus" />
                        </span>
                      }
                    >
                      <BotFace color={tpl.color} accessory={tpl.accessory} state="free" size="lg" decorative />
                    </Show>
                    <span>
                      <b class="tpl-title">{i18n.t(`bots.templates.${tpl.id}.title` as TranslationKey)}</b>
                      <span class="cap tpl-summary">
                        {i18n.t(`bots.templates.${tpl.id}.summary` as TranslationKey)}
                      </span>
                    </span>
                  </button>
                );
              }}
            </For>
          </div>
          <Show when={!formVisible()}>
            <p class="cap form-first-hint">{i18n.t("bots.form.firstHint")}</p>
          </Show>
        </Show>
      </div>

      <Show when={formVisible()}>
        <div class="botform">
          <div class="botform-main">
            <form
              novalidate
              onSubmit={(event) => {
                event.preventDefault();
                requestSubmit();
              }}
            >
              <Show when={provisionFailedBot()}>
                {(failedBot) => (
                  <div class="notice danger botform-banner" role="alert">
                    <Icon name="alert-circle" />
                    <div class="notice-text">
                      <b>{i18n.t("bots.form.provisionFailedTitle")}</b>
                      <span> {i18n.t("bots.form.provisionFailedBody")}</span>
                    </div>
                    <div class="botform-banner-actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={retryingProvision()}
                        onClick={() => void handleRetryProvision()}
                      >
                        {retryingProvision()
                          ? i18n.t("bots.form.provisionRetrying")
                          : i18n.t("bots.form.provisionRetry")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={retryingProvision()}
                        onClick={() => props.onOpenDm?.(failedBot().id, provisionConversationId())}
                      >
                        {i18n.t("bots.form.openDmAnyway")}
                      </Button>
                    </div>
                  </div>
                )}
              </Show>

              <Show when={formError()}>
                {(message) => (
                  <div class="notice danger botform-banner" role="alert">
                    <Icon name="alert-circle" />
                    <span class="notice-text">{message()}</span>
                  </div>
                )}
              </Show>

              <section class="fsec">
                <h3>{i18n.t("bots.form.sections.face")}</h3>

                <div class="field">
                  <span class="label" id={`bot-color-label-${ids}`}>
                    {i18n.t("bots.form.color")}
                  </span>
                  <div
                    class="swatches"
                    role="radiogroup"
                    aria-labelledby={`bot-color-label-${ids}`}
                    aria-describedby={`bot-color-help-${ids}`}
                  >
                    <For each={BOT_COLORS}>
                      {(item, index) => {
                        const taken = () => takenColors().has(item);
                        const colorName = () => i18n.t(`bots.colors.${item}` as TranslationKey);
                        const ariaLabel = () =>
                          taken() ? i18n.t("bots.colors.taken", { color: colorName() }) : colorName();
                        return (
                          // biome-ignore lint/a11y/useSemanticElements: custom color swatch radio group per design/guide-rosto.html
                          <button
                            ref={(el) => {
                              swatchButtons[index()] = el;
                            }}
                            type="button"
                            role="radio"
                            class={["swatch", `c-${item}`, { taken: taken() }]}
                            aria-checked={color() === item ? "true" : "false"}
                            aria-label={ariaLabel()}
                            tabindex={color() === item ? 0 : -1}
                            disabled={submitting()}
                            data-color={item}
                            onClick={() => {
                              setColor(item);
                              setDirty(true);
                            }}
                            onKeyDown={(event) => {
                              const next = radioKeyIndex(event, index(), BOT_COLORS.length);
                              if (next === undefined) return;
                              event.preventDefault();
                              const picked = BOT_COLORS[next];
                              if (picked !== undefined) {
                                setColor(picked);
                                setDirty(true);
                                swatchButtons[next]?.focus();
                              }
                            }}
                          />
                        );
                      }}
                    </For>
                  </div>
                  <span id={`bot-color-help-${ids}`} class="help">
                    {i18n.t("bots.form.colorHelp")}
                  </span>
                </div>

                <div class="field">
                  <span class="label" id={`bot-acc-label-${ids}`}>
                    {i18n.t("bots.form.accessory")}
                  </span>
                  <div
                    class="accs"
                    role="radiogroup"
                    aria-labelledby={`bot-acc-label-${ids}`}
                    aria-describedby={faceConflict() !== undefined ? `bot-face-warn-${ids}` : undefined}
                  >
                    <For each={BOT_ACCESSORIES}>
                      {(item, index) => (
                        // biome-ignore lint/a11y/useSemanticElements: custom accessory radio group per design/guide-rosto.html
                        <button
                          ref={(el) => {
                            accessoryButtons[index()] = el;
                          }}
                          type="button"
                          role="radio"
                          class="acc"
                          aria-checked={accessory() === item ? "true" : "false"}
                          aria-label={i18n.t(`bots.accessories.${item}` as TranslationKey)}
                          tabindex={accessory() === item ? 0 : -1}
                          disabled={submitting()}
                          data-accessory={item}
                          onClick={() => {
                            setAccessory(item);
                            setDirty(true);
                          }}
                          onKeyDown={(event) => {
                            const next = radioKeyIndex(event, index(), BOT_ACCESSORIES.length);
                            if (next === undefined) return;
                            event.preventDefault();
                            const picked = BOT_ACCESSORIES[next];
                            if (picked !== undefined) {
                              setAccessory(picked);
                              setDirty(true);
                              accessoryButtons[next]?.focus();
                            }
                          }}
                        >
                          <BotFace color={color()} accessory={item} state="free" size="lg" decorative />
                        </button>
                      )}
                    </For>
                  </div>
                  <Show when={faceConflict()}>
                    {(conflict) => (
                      <div id={`bot-face-warn-${ids}`} class="msg warn" role="status">
                        <Icon name="alert-triangle" />
                        <span>{i18n.t("bots.form.faceConflict", { name: conflict().name })}</span>
                      </div>
                    )}
                  </Show>
                </div>
              </section>

              <section class="fsec">
                <h3>{i18n.t("bots.form.sections.identity")}</h3>

                <Input
                  id={`bot-name-${ids}`}
                  label={i18n.t("bots.form.name")}
                  placeholder={i18n.t("bots.form.namePlaceholder")}
                  maxlength={BOT_NAME_MAX_LENGTH}
                  showCount
                  disabled={submitting()}
                  value={name()}
                  error={nameError()}
                  onInput={(event) => {
                    setName(event.currentTarget.value);
                    setNameError(undefined);
                    setDirty(true);
                  }}
                />

                <Input
                  id={`bot-description-${ids}`}
                  label={i18n.t("bots.form.description")}
                  optional={i18n.t("bots.form.optional")}
                  placeholder={i18n.t("bots.form.descriptionPlaceholder")}
                  help={i18n.t("bots.form.descriptionHelp")}
                  maxlength={BOT_DESCRIPTION_MAX_LENGTH}
                  disabled={submitting()}
                  value={description()}
                  onInput={(event) => {
                    setDescription(event.currentTarget.value);
                    setDirty(true);
                  }}
                />

                <Textarea
                  id={`bot-instructions-${ids}`}
                  class="botform-instructions"
                  label={i18n.t("bots.form.instructions")}
                  optional={i18n.t("bots.form.optional")}
                  placeholder={i18n.t("bots.form.instructionsPlaceholder")}
                  help={i18n.t("bots.form.instructionsHelp")}
                  rows={5}
                  disabled={submitting()}
                  value={instructions()}
                  onInput={(event) => {
                    setInstructions(event.currentTarget.value);
                    setDirty(true);
                  }}
                />
              </section>

              <section class="fsec">
                <h3>{i18n.t("bots.form.sections.brain")}</h3>

                <Show when={retired.brain}>
                  {(change) => (
                    <div class="notice warn" role="status">
                      <Icon name="switch-horizontal" />
                      <span>
                        {i18n.t("bots.form.retiredModel", {
                          from: formatModelName(change().from),
                          to: formatModelName(change().to),
                        })}
                      </span>
                    </div>
                  )}
                </Show>
                <Show when={retired.fallback}>
                  {(change) => (
                    <div class="notice warn" role="status">
                      <Icon name="switch-horizontal" />
                      <span>
                        {i18n.t("bots.form.retiredFallback", {
                          from: formatModelName(change().from),
                          to: formatModelName(change().to),
                        })}
                      </span>
                    </div>
                  )}
                </Show>

                <div class="two">
                  <Select
                    label={i18n.t("bots.form.primaryModel")}
                    options={primaryOptions()}
                    value={brainValue()}
                    disabled={submitting()}
                    onChange={(next) => {
                      setBrainValue(next);
                      setDirty(true);
                    }}
                  />
                  <Show when={uiMode.advanced()}>
                    <Select
                      label={i18n.t("bots.form.fallbackModel")}
                      optional={i18n.t("bots.form.optional")}
                      options={fallbackOptions()}
                      value={fallbackValue()}
                      disabled={submitting()}
                      onChange={handleFallbackChange}
                    />
                  </Show>
                </div>
                <Show when={uiMode.advanced()}>
                  <span class="help botform-brain-help">{i18n.t("bots.form.fallbackHelp")}</span>
                </Show>

                <Show when={uiMode.advanced() && fallbackBrain() !== undefined}>
                  <div class="botform-fallback-auth">
                    <Checkbox
                      checked={fallbackAuthorized()}
                      disabled={submitting()}
                      label={i18n.t("bots.form.fallbackAuthorize")}
                      description={i18n.t("bots.form.fallbackAuthorizeHelp")}
                      onChange={(checked) => {
                        setFallbackAuthorized(checked);
                        setDirty(true);
                      }}
                    />
                  </div>
                </Show>
              </section>

              <Show when={uiMode.advanced()}>
                <section class="fsec">
                  <h3>{i18n.t("bots.form.sections.workspace")}</h3>

                  <Input
                    id={`bot-volume-${ids}`}
                    label={i18n.t("bots.form.workspacePath")}
                    help={i18n.t("bots.form.workspaceHelp")}
                    mono
                    readonly
                    value={volumePath()}
                  />
                </section>
              </Show>

              <Show when={uiMode.advanced() && props.mode === "edit" && props.permissionApi}>
                <section class="fsec" aria-labelledby={`git-title-${ids}`}>
                  <h3 id={`git-title-${ids}`}>
                    <Icon name="shield-check" /> {i18n.t("bots.form.git.title")}
                  </h3>
                  <Show
                    when={permissions()}
                    fallback={
                      <Show when={loadFailed()} fallback={<span role="status">{i18n.t("bots.form.git.loading")}</span>}>
                        <span role="alert">{i18n.t("bots.form.git.loadFailed")}</span>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={submitting()}
                          onClick={() => void loadPermissions()}
                        >
                          {i18n.t("bots.form.git.retry")}
                        </Button>
                      </Show>
                    }
                  >
                    <For each={permissionKeys}>
                      {(key) => (
                        <Checkbox
                          label={i18n.t(`bots.form.git.${key}`)}
                          checked={permissions()?.[key] === true}
                          description={i18n.t(`bots.form.git.${key}Help`)}
                          disabled={submitting() || (key === "gitWrite" && !permissions()?.gitRead)}
                          onChange={(checked) => changePermission(key, checked)}
                        />
                      )}
                    </For>
                  </Show>
                </section>
              </Show>

              <SimpleModeHint text={i18n.t("uiMode.botFormHint")} />

              <div class="form-foot">
                <span class="cap botform-foot-hint">
                  {submitting()
                    ? props.mode === "create"
                      ? i18n.t("bots.form.creating")
                      : i18n.t("bots.form.saving")
                    : props.mode === "create"
                      ? i18n.t("bots.form.shortcutCreate")
                      : i18n.t("bots.form.shortcutSave")}
                </span>
                <Button type="button" variant="ghost" disabled={submitting()} onClick={handleCancel}>
                  {props.mode === "create" ? i18n.t("bots.form.cancel") : i18n.t("bots.form.discard")}
                </Button>
                <Button type="submit" variant="primary" loading={submitting()}>
                  {props.mode === "create" ? i18n.t("bots.form.create") : i18n.t("bots.form.save")}
                </Button>
              </div>
            </form>
            {props.after}
          </div>

          <aside class="preview-card" aria-label={i18n.t("bots.form.previewLabel")}>
            <BotFace
              color={color()}
              accessory={accessory()}
              state={previewState()}
              size="xl"
              label={previewName() || i18n.t("bots.form.previewUnnamed")}
            />
            <div class={["nm", { "is-unnamed": previewName() === "" }]}>
              {previewName() || i18n.t("bots.form.previewUnnamed")}
            </div>
            <Show when={description().trim() !== ""}>
              <span class="cap">{description().trim()}</span>
            </Show>

            <div class="side">
              <div class="cap preview-side-head">{i18n.t("bots.form.previewSidebar")}</div>
              <div class="nav">
                <div class="nav-item preview-sidebar-row">
                  <BotFace color={color()} accessory={accessory()} state={previewState()} size="md" decorative />
                  <span class={["ellipsis", { "is-unnamed": previewName() === "" }]}>
                    {previewName() || i18n.t("bots.form.previewUnnamed")}
                  </span>
                </div>
              </div>
            </div>

            <div class="side">
              <div class="cap">{formatBrainLabel(primaryBrain())}</div>
              <Show when={uiMode.advanced() && fallbackBrain()}>
                {(fb) => (
                  <>
                    <div class="cap">{i18n.t("bots.form.previewFallback", { model: formatBrainLabel(fb()) })}</div>
                    <div class={["cap", fallbackAuthorized() ? "preview-auth-ok" : "preview-auth-warn"]}>
                      {fallbackAuthorized()
                        ? i18n.t("bots.form.previewFallbackAuthorized")
                        : i18n.t("bots.form.previewFallbackPending")}
                    </div>
                  </>
                )}
              </Show>
            </div>
          </aside>
        </div>
      </Show>

      <Dialog
        open={confirmConflictOpen()}
        onOpenChange={setConfirmConflictOpen}
        title={i18n.t("bots.form.faceConflictConfirmTitle", { name: faceConflict()?.name ?? "" })}
        description={i18n.t("bots.form.faceConflictConfirmBody", { name: faceConflict()?.name ?? "" })}
        actions={
          <>
            <Button variant="secondary" onClick={() => setConfirmConflictOpen(false)}>
              {i18n.t("bots.form.faceConflictConfirmBack")}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setConfirmConflictOpen(false);
                void executeSubmit();
              }}
            >
              {i18n.t("bots.form.faceConflictConfirmAction")}
            </Button>
          </>
        }
      />

      <Dialog
        open={confirmDiscardOpen()}
        onOpenChange={setConfirmDiscardOpen}
        title={i18n.t("bots.form.discardTitle")}
        description={i18n.t("bots.form.discardBody")}
        actions={
          <>
            <Button variant="secondary" onClick={() => setConfirmDiscardOpen(false)}>
              {i18n.t("bots.form.discardBack")}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmDiscardOpen(false);
                props.onCancel?.();
              }}
            >
              {i18n.t("bots.form.discardConfirm")}
            </Button>
          </>
        }
      />
    </div>
  );
}
