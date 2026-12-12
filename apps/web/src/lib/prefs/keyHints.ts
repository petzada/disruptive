/**
 * The last 4 characters of a secret saved in the vault, so Ajustes can show "•••• abcd" (spec m1/08:
 * the key never shows up again, only its last 4 characters). The vault never gives the value back,
 * so the UI keeps these 4 itself when the user saves the key. Nothing else of the secret is stored.
 */
import { type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "./storage.ts";

const keyOf = (account: string) => `${STORAGE_PREFIX}keyHint.${account}`;
const HINT_LENGTH = 4;

/** The last 4 characters, or `""` for a value too short to show any of it. */
export function keyHint(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= HINT_LENGTH * 3 ? trimmed.slice(-HINT_LENGTH) : "";
}

export function loadKeyHint(store: KeyValueStore | undefined, account: string): string | undefined {
  const raw = readString(store, keyOf(account));
  return raw === undefined || raw === "" || raw.length > HINT_LENGTH ? undefined : raw;
}

export function saveKeyHint(store: KeyValueStore | undefined, account: string, hint: string): void {
  writeString(store, keyOf(account), hint.slice(-HINT_LENGTH));
}

export function clearKeyHint(store: KeyValueStore | undefined, account: string): void {
  writeString(store, keyOf(account), "");
}
