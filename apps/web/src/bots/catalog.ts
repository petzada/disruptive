/**
 * Bot creation templates (screen 03), brain/model catalog (compatible with `docs/contracts/bots-rpc.md`),
 * and appearance conflict helpers.
 */
import type { BotAccessory, BotColor, IconName } from "@disruptive/ui";

import type { BotBrain, BotBrainKind, BotFace } from "../../../../packages/contracts/src/bots/bots.ts";
import type { Bot } from "../lib/bots/index.ts";

export type BotTemplateId = "qa" | "prReviewer" | "research" | "inbox" | "deploy" | "docs" | "blank";

export interface BotTemplate {
  readonly id: BotTemplateId;
  readonly color: BotColor;
  readonly accessory: BotAccessory;
  readonly brain: BotBrain;
  readonly blank?: boolean;
}

/** The 6 templates of screen 03 plus "Do zero" (`blank`). */
export const BOT_TEMPLATES: readonly BotTemplate[] = [
  { id: "qa", color: "teal", accessory: "dish", brain: { kind: "claude", model: "claude-sonnet-4-5" } },
  { id: "prReviewer", color: "coral", accessory: "antenna", brain: { kind: "claude", model: "claude-opus-4-1" } },
  { id: "research", color: "violet", accessory: "twin", brain: { kind: "acp", model: "gemini/gemini-2.5-pro" } },
  { id: "inbox", color: "amber", accessory: "ears", brain: { kind: "claude", model: "claude-haiku-4-5" } },
  { id: "deploy", color: "sky", accessory: "prop", brain: { kind: "claude", model: "claude-sonnet-4-5" } },
  { id: "docs", color: "slate", accessory: "bulb", brain: { kind: "claude", model: "claude-sonnet-4-5" } },
  {
    id: "blank",
    color: "teal",
    accessory: "antenna",
    brain: { kind: "claude", model: "claude-sonnet-4-5" },
    blank: true,
  },
];

export interface BotModelOption {
  readonly kind: BotBrainKind;
  readonly model: string;
  readonly label: string;
  readonly icon: IconName;
}

export const BOT_MODEL_OPTIONS: readonly BotModelOption[] = [
  { kind: "claude", model: "claude-sonnet-4-5", label: "Claude Code · Sonnet 4.5", icon: "sparkles" },
  { kind: "claude", model: "claude-opus-4-1", label: "Claude Code · Opus 4.1", icon: "sparkles" },
  { kind: "claude", model: "claude-haiku-4-5", label: "Claude Code · Haiku 4.5", icon: "bolt" },
  { kind: "acp", model: "gemini/gemini-2.5-pro", label: "Gemini CLI · Gemini 2.5 Pro", icon: "terminal-2" },
  { kind: "acp", model: "gemini/gemini-2.5-flash", label: "Gemini CLI · Gemini 2.5 Flash", icon: "terminal-2" },
  { kind: "api", model: "anthropic/claude-sonnet-4-5", label: "API · Anthropic Sonnet 4.5", icon: "key" },
  { kind: "api", model: "openai/gpt-5", label: "API · OpenAI GPT-5", icon: "key" },
];

export const DEFAULT_BRAIN: BotBrain = { kind: "claude", model: "claude-sonnet-4-5" };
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

export function formatBrainLabel(brain: BotBrain): string {
  const found = BOT_MODEL_OPTIONS.find((item) => item.kind === brain.kind && item.model === brain.model);
  return found === undefined ? `${brain.kind} · ${brain.model}` : found.label;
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
