/**
 * What the person types to connect this computer to the VPS (#160): the address, the eight-digit code or
 * the content of the pairing QR. Pure functions; the native side validates again before sending.
 */
import {
  DEVICE_LABEL_MAX_LENGTH,
  decodePairingText,
  isPairingOrigin,
  normalizeDeviceLabel,
  pairingCodeFromFragment,
} from "../../../../../packages/contracts/src/bots/devices.ts";

export { DEVICE_LABEL_MAX_LENGTH, normalizeDeviceLabel, pairingCodeFromFragment };

/**
 * Turns what was typed into the canonical origin `https://host[:port]`. A bare host gets `https://`. Plain
 * `http://`, paths, queries, fragments and credentials are refused: the code only goes over HTTPS, to the
 * exact origin the person confirms.
 */
export function normalizeOrigin(input: string): string | null {
  const text = input.trim();
  if (text === "" || text.length > 512) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) return null;
  if (/[?#]$/.test(text)) return null;
  return isPairingOrigin(url.origin) ? url.origin : null;
}

/** Accepts `1234 5678`, `1234-5678` and the like. Returns the eight digits, or `null`. */
export function normalizeCode(input: string): string | null {
  const digits = input.replace(/[\s.-]/g, "");
  return /^[0-9]{8}$/.test(digits) ? digits : null;
}

/** `12345678` → `1234 5678`, the way the VPS page shows it. */
export function formatCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)} ${code.slice(4)}` : code;
}

export interface PairingTarget {
  readonly origin: string;
  readonly code: string;
}

/**
 * Reads the content of the pairing QR, as scanned or copied from the VPS page: the link
 * `https://host/bots/#pair=<code>` (#351) or the old JSON `{version:1, origin, code}`. External content: anything
 * outside the contract is `null`, and the origin still needs the person's confirmation.
 */
export function parsePairingText(input: string): PairingTarget | null {
  return decodePairingText(input.trim());
}
