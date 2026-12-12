// Minimal stand-ins for the two helpers keyCodes.ts imported from the T3 shared package.
export function isMacPlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export const US_SHIFTED_TO_UNSHIFTED_KEYS: ReadonlyMap<string, string> = new Map([
  ["!", "1"], ["@", "2"], ["#", "3"], ["$", "4"], ["%", "5"], ["^", "6"], ["&", "7"],
  ["*", "8"], ["(", "9"], [")", "0"], ["~", "`"], ["_", "-"], ["+", "="], ["{", "["],
  ["}", "]"], ["|", "\\"], [":", ";"], ['"', "'"], ["<", ","], [">", "."], ["?", "/"],
]);
