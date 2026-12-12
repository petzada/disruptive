import type { MessageTree } from "./catalog.ts";
import { isPluralNode } from "./plural.ts";

/** Values for `{name}` placeholders. `count` also selects the plural form. */
export type TranslationVars = Readonly<Record<string, string | number>>;

const pluralRulesCache = new Map<string, Intl.PluralRules>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();

function pluralRules(locale: string): Intl.PluralRules {
  let rules = pluralRulesCache.get(locale);
  if (rules === undefined) {
    rules = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, rules);
  }
  return rules;
}

function numberFormat(locale: string): Intl.NumberFormat {
  let format = numberFormatCache.get(locale);
  if (format === undefined) {
    format = new Intl.NumberFormat(locale);
    numberFormatCache.set(locale, format);
  }
  return format;
}

/** Walks a dotted key through the tree. Returns `undefined` when any segment is missing. */
export function lookup(tree: MessageTree | undefined, key: string): string | MessageTree | undefined {
  let node: string | MessageTree | undefined = tree;
  for (const segment of key.split(".")) {
    if (node === undefined || typeof node === "string") return undefined;
    node = node[segment];
  }
  return node;
}

/**
 * Replaces `{name}` with `vars.name`. Numbers are formatted for the locale
 * (1234 → "1.234" in pt-BR). Unknown placeholders are left as they are.
 */
export function interpolate(template: string, locale: string, vars?: TranslationVars): string {
  if (vars === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = vars[name];
    if (value === undefined) return match;
    return typeof value === "number" ? numberFormat(locale).format(value) : value;
  });
}

/**
 * Turns a looked-up node into a string: a string is used as is; a plural node
 * picks the form for `vars.count` with `Intl.PluralRules` (falls back to
 * `other`). Anything else (a group, or nothing) gives `undefined`.
 */
export function resolveMessage(
  node: string | MessageTree | undefined,
  locale: string,
  vars?: TranslationVars,
): string | undefined {
  if (node === undefined) return undefined;
  let template: string | undefined;
  if (typeof node === "string") {
    template = node;
  } else if (isPluralNode(node)) {
    const count = vars?.count;
    const category = typeof count === "number" ? pluralRules(locale).select(count) : "other";
    const form = node[category] ?? node.other;
    template = typeof form === "string" ? form : undefined;
  }
  return template === undefined ? undefined : interpolate(template, locale, vars);
}
