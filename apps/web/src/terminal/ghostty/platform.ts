/**
 * Stand-ins for the T3 Code helpers the ghostty adapter imported (`@t3tools/shared/keybindings`,
 * `keybindingMatching`, `lib/utils`, `lib/selectionActions`), reduced to what the adapter uses.
 */

export function isMacPlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** Two clicks closer than this make a double (word) or triple (line) click. */
export const SELECTION_MULTI_CLICK_INTERVAL_MS = 500;

export const US_SHIFTED_TO_UNSHIFTED_KEYS: ReadonlyMap<string, string> = new Map([
  ["!", "1"],
  ["@", "2"],
  ["#", "3"],
  ["$", "4"],
  ["%", "5"],
  ["^", "6"],
  ["&", "7"],
  ["*", "8"],
  ["(", "9"],
  [")", "0"],
  ["~", "`"],
  ["_", "-"],
  ["+", "="],
  ["{", "["],
  ["}", "]"],
  ["|", "\\"],
  [":", ";"],
  ['"', "'"],
  ["<", ","],
  [">", "."],
  ["?", "/"],
]);

/**
 * The names a key event answers to, lowercased: the layout key plus, for letter keys, the physical
 * letter (so Ctrl+Shift+C still matches on layouts that put another character on that key).
 */
export function resolveEventKeys(event: Pick<KeyboardEvent, "key" | "code">): Set<string> {
  const keys = new Set([event.key.toLowerCase()]);
  const letter = event.key.length === 1 || event.key === "Dead" ? /^Key([A-Z])$/.exec(event.code)?.[1] : undefined;
  if (letter !== undefined) keys.add(letter.toLowerCase());
  return keys;
}
