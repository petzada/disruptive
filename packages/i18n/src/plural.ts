import type { MessageTree } from "./catalog.ts";

export const pluralCategories: readonly Intl.LDMLPluralRule[] = ["zero", "one", "two", "few", "many", "other"];

/** A plural leaf: only plural categories as keys, all strings, and `other` present. */
export function isPluralNode(node: MessageTree): boolean {
  const entries = Object.entries(node);
  if (typeof node.other !== "string") return false;
  return entries.every(
    ([key, value]) => typeof value === "string" && (pluralCategories as readonly string[]).includes(key),
  );
}
