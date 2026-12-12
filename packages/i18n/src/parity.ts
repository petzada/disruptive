import type { MessageTree } from "./catalog.ts";
import { isPluralNode } from "./plural.ts";

/**
 * Lists every leaf of a catalog as a dotted key. Plural forms count as their
 * own keys, written `key#form` (e.g. `shell.projectCount#one`), so both files
 * must have the same plural forms.
 */
export function collectKeys(tree: MessageTree, prefix = ""): string[] {
  const keys: string[] = [];
  for (const [name, value] of Object.entries(tree)) {
    const path = `${prefix}${name}`;
    if (typeof value === "string") {
      keys.push(path);
    } else if (isPluralNode(value)) {
      for (const form of Object.keys(value)) keys.push(`${path}#${form}`);
    } else {
      keys.push(...collectKeys(value, `${path}.`));
    }
  }
  return keys.sort();
}

export interface ParityReport {
  /** Keys in the reference catalog that the other catalog lacks. */
  readonly missing: readonly string[];
  /** Keys in the other catalog that the reference lacks. */
  readonly extra: readonly string[];
}

/** Compares two catalogs key by key (plural forms included). */
export function checkParity(reference: MessageTree, other: MessageTree): ParityReport {
  const referenceKeys = collectKeys(reference);
  const otherKeys = collectKeys(other);
  const otherSet = new Set(otherKeys);
  const referenceSet = new Set(referenceKeys);
  return {
    missing: referenceKeys.filter((key) => !otherSet.has(key)),
    extra: otherKeys.filter((key) => !referenceSet.has(key)),
  };
}

export function hasParity(report: ParityReport): boolean {
  return report.missing.length === 0 && report.extra.length === 0;
}
