/**
 * Bot creation templates (screen 03), the selector's view of the shared model catalog
 * (`packages/contracts/src/bots/models.ts`, issue #348), retired-model helpers and appearance conflict helpers.
 */

import {
  BOT_MODELS,
  type BotBrain,
  type BotBrainKind,
  type BotFace,
  type BotModelEntry,
  type BotPatchRequest,
  DEFAULT_BOT_BRAIN,
  findBotModel,
  retiredBotModelSuccessor,
} from "@disruptive/contracts";
import type { BotAccessory, BotColor, IconName } from "@disruptive/ui";
import type { Bot } from "../lib/bots/index.ts";
import { modelLabel } from "../lib/thread/format.ts";

export type BotTemplateId = "qa" | "prReviewer" | "research" | "inbox" | "deploy" | "docs" | "blank";

export interface BotTemplate {
  readonly id: BotTemplateId;
  readonly color: BotColor;
  readonly accessory: BotAccessory;
  readonly brain: BotBrain;
  readonly blank?: boolean;
}

/** The 6 templates of screen 03 plus "Do zero" (`blank`). Models come from the shared catalog (issue #348). */
export const BOT_TEMPLATES: readonly BotTemplate[] = [
  { id: "qa", color: "teal", accessory: "dish", brain: { kind: "claude", model: "claude-sonnet-5-5" } },
  { id: "prReviewer", color: "coral", accessory: "antenna", brain: { kind: "claude", model: "claude-opus-5-5" } },
  { id: "research", color: "violet", accessory: "twin", brain: { kind: "claude", model: "claude-opus-5-5" } },
  { id: "inbox", color: "amber", accessory: "ears", brain: { kind: "claude", model: "claude-haiku-5-5" } },
  { id: "deploy", color: "sky", accessory: "prop", brain: { kind: "claude", model: "claude-sonnet-5-5" } },
  { id: "docs", color: "slate", accessory: "bulb", brain: { kind: "claude", model: "claude-sonnet-5-5" } },
  {
    id: "blank",
    color: "teal",
    accessory: "antenna",
    brain: { ...DEFAULT_BOT_BRAIN },
    blank: true,
  },
];

export interface BotModelOption {
  readonly kind: BotBrainKind;
  readonly model: string;
  readonly label: string;
  readonly icon: IconName;
}

/** Product names (`Claude Code`, `API · Anthropic`) are brand names, the same in every language. */
function brainPrefix(kind: BotBrainKind): string {
  if (kind === "claude") return "Claude Code · ";
  if (kind === "api") return "API · Anthropic ";
  return "ACP · ";
}

function optionIcon(entry: BotModelEntry): IconName {
  if (entry.kind === "api") return "key";
  return entry.family === "haiku" ? "bolt" : "sparkles";
}

/** The selector's options: exactly the shared catalog (`packages/contracts/src/bots/models.ts`). */
export const BOT_MODEL_OPTIONS: readonly BotModelOption[] = BOT_MODELS.map((entry) => ({
  kind: entry.kind,
  model: entry.model,
  label: `${brainPrefix(entry.kind)}${entry.name}`,
  icon: optionIcon(entry),
}));

export const DEFAULT_BRAIN: BotBrain = { ...DEFAULT_BOT_BRAIN };
export const NO_FALLBACK_VALUE = "__none__";

export function encodeBrainOption(brain: BotBrain): string {
  return `${brain.kind}:${brain.model}`;
}

export function decodeBrainOption(value: string): BotBrain | undefined {
  const sep = value.indexOf(":");
  if (sep <= 0) return undefined;
  const kind = value.slice(0, sep);
  const model = value.slice(sep + 1);
  if ((kind !== "claude" && kind !== "acp" && kind !== "api") || model === "") return undefined;
  return { kind, model };
}

/**
 * The label of any brain, read from the bot itself: the catalog's label, or a readable name built from the id
 * (`claude-sonnet-4-5` → `Claude Code · Sonnet 4.5`) for models outside the catalog, such as retired ones.
 */
export function formatBrainLabel(brain: BotBrain): string {
  const found = BOT_MODEL_OPTIONS.find((item) => item.kind === brain.kind && item.model === brain.model);
  if (found !== undefined) return found.label;
  if (brain.kind === "claude") return `${brainPrefix("claude")}${modelLabel(brain.model) ?? brain.model}`;
  if (brain.kind === "api" && brain.model.startsWith("anthropic/")) {
    const id = brain.model.slice("anthropic/".length);
    return `${brainPrefix("api")}${modelLabel(id) ?? id}`;
  }
  return `${brain.kind} · ${brain.model}`;
}

/** Short model name for running text (`Sonnet 4.5`), without the runtime prefix. */
export function formatModelName(brain: BotBrain): string {
  const found = findBotModel(brain);
  if (found !== undefined) return found.name;
  const id =
    brain.kind === "api" && brain.model.startsWith("anthropic/") ? brain.model.slice("anthropic/".length) : brain.model;
  return modelLabel(id) ?? id;
}

export interface RetiredSwitch {
  readonly from: BotBrain;
  readonly to: BotBrain;
}

/** What of this bot runs on a successor because its model was retired. Empty when nothing was retired. */
export function retiredModels(bot: Pick<Bot, "brain" | "fallback">): {
  readonly brain?: RetiredSwitch;
  readonly fallback?: RetiredSwitch;
} {
  const brainTo = retiredBotModelSuccessor(bot.brain);
  const fallbackTo = bot.fallback === undefined ? undefined : retiredBotModelSuccessor(bot.fallback);
  return {
    ...(brainTo === undefined ? {} : { brain: { from: bot.brain, to: brainTo } }),
    ...(fallbackTo === undefined || bot.fallback === undefined
      ? {}
      : { fallback: { from: { kind: bot.fallback.kind, model: bot.fallback.model }, to: fallbackTo } }),
  };
}

/** The patch that saves the retired → successor switch, keeping the fallback's authorization as it was. */
export function retiredSwitchPatch(bot: Pick<Bot, "brain" | "fallback">): BotPatchRequest | undefined {
  const retired = retiredModels(bot);
  if (retired.brain === undefined && retired.fallback === undefined) return undefined;
  return {
    ...(retired.brain === undefined ? {} : { brain: retired.brain.to }),
    ...(retired.fallback === undefined || bot.fallback === undefined
      ? {}
      : { fallback: { ...retired.fallback.to, authorized: bot.fallback.authorized } }),
  };
}

/** Colors already taken by other bots (shown with a subtle dot, still selectable). */
export function usedBotColors(bots: readonly Bot[], ignoreBotId?: string): ReadonlySet<string> {
  const used = new Set<string>();
  for (const bot of bots) {
    if (ignoreBotId !== undefined && bot.id === ignoreBotId) continue;
    used.add(bot.face.color);
  }
  return used;
}

/** Finds another bot with the exact same color AND accessory (warning only, never blocks). */
export function findFaceConflict(bots: readonly Bot[], face: BotFace, ignoreBotId?: string): Bot | undefined {
  return bots.find(
    (bot) =>
      (ignoreBotId === undefined || bot.id !== ignoreBotId) &&
      bot.face.color === face.color &&
      bot.face.accessory === face.accessory,
  );
}
