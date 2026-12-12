import type { Messages } from "./catalog.ts";

/** A plural leaf: `{ "one": "...", "other": "..." }`. `other` is required. */
type PluralLeaf = { readonly other: string };

/** Every dotted path to a leaf (string or plural object) of `T`. */
export type KeyPaths<T, Prefix extends string = ""> = {
  [K in keyof T & string]: T[K] extends string
    ? `${Prefix}${K}`
    : T[K] extends PluralLeaf
      ? `${Prefix}${K}`
      : KeyPaths<T[K], `${Prefix}${K}.`>;
}[keyof T & string];

/** A valid translation key. `t("chave.errada")` is a type error. */
export type TranslationKey = KeyPaths<Messages>;
