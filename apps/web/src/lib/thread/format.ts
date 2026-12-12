/** Numbers of the thread footer and the turn footer: duration, tokens, model name, context use. */
import type { ContextUsage, TurnUsage } from "@disruptive/contracts";

/** `{h, m, s}` of a duration, for `thread.duration.*` ("6m 12s", "1h 04m", "12s", "0,4s"). */
export function durationParts(ms: number): {
  key: "ms" | "s" | "m" | "h";
  h: number;
  m: number;
  s: number;
  tenths: number;
} {
  const total = Math.max(0, ms);
  if (total < 1000) return { key: "ms", h: 0, m: 0, s: 0, tenths: Math.max(1, Math.round(total / 100)) / 10 };
  const seconds = Math.floor(total / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return { key: h > 0 ? "h" : m > 0 ? "m" : "s", h, m, s, tenths: 0 };
}

/** Tokens of a turn, all counted (what the provider read and wrote). */
export function totalTokens(usage: TurnUsage): number {
  return usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

/** Share of the context window used, 0 to 100. Undefined without data. */
export function contextPercent(usage: ContextUsage | undefined): number | undefined {
  if (usage === undefined || usage.windowTokens <= 0) return undefined;
  return Math.min(100, Math.max(0, Math.round((usage.usedTokens / usage.windowTokens) * 100)));
}

/** Level of the context bar (spec m1/03 §Painel: colors from 70% and from 85%). */
export function contextLevel(percent: number): "ok" | "warn" | "danger" {
  if (percent >= 85) return "danger";
  if (percent >= 70) return "warn";
  return "ok";
}

/**
 * A readable model name: `claude-opus-4-1-20250805` → `Opus 4.1`, `claude-sonnet-4-5` → `Sonnet 4.5`.
 * Undefined for `default` (the caller shows "padrão do Claude Code"). Unknown ids come back as they are.
 */
export function modelLabel(model: string | undefined): string | undefined {
  if (model === undefined || model === "" || model === "default") return undefined;
  const match = /^claude-(?:(\d+(?:-\d)?)-)?([a-z]+)(?:-(\d+))?(?:-(\d))?(?:-\d{8})?(?:\[.*\])?$/i.exec(model);
  if (match === null) return model;
  const family = match[2] ?? "";
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  // `claude-3-5-sonnet` (old order) or `claude-sonnet-4-5` (new order).
  const version = match[1] !== undefined ? match[1].replace("-", ".") : [match[3], match[4]].filter(Boolean).join(".");
  return version === "" ? name : `${name} ${version}`;
}
