/**
 * Bytes ↔ text for the editor (spec m1/06 §Arquivos): basic encoding detection, binary detection and
 * the atomic write (a temporary file in the same folder, then a rename over the target).
 */
import { randomUUID } from "node:crypto";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { FileEncoding, FileEol } from "@disruptive/contracts";

/** Bytes looked at for a NUL (git looks at the first 8000 too). */
const SNIFF_BYTES = 8000;

export type Decoded =
  | { readonly kind: "binary" }
  | { readonly kind: "text"; readonly content: string; readonly encoding: FileEncoding; readonly eol: FileEol };

const swapPairs = (bytes: Uint8Array): Uint8Array => {
  const swapped = new Uint8Array(bytes.length - (bytes.length % 2));
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    swapped[index] = bytes[index + 1] ?? 0;
    swapped[index + 1] = bytes[index] ?? 0;
  }
  return swapped;
};

/** `crlf` when most line breaks are `\r\n`; `lf` otherwise (and for a file without line breaks). */
export function detectEol(text: string): FileEol {
  let crlf = 0;
  let lf = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    if (index > 0 && text.charCodeAt(index - 1) === 13) crlf++;
    else lf++;
  }
  return crlf > lf ? "crlf" : "lf";
}

/**
 * Text of `bytes`: a BOM decides (UTF-8, UTF-16 LE/BE); without one, a NUL in the first bytes means
 * binary, valid UTF-8 is UTF-8, anything else is read as Latin-1 (every byte is a character).
 */
export function decodeText(bytes: Uint8Array): Decoded {
  const text = (content: string, encoding: FileEncoding): Decoded => ({
    kind: "text",
    content,
    encoding,
    eol: detectEol(content),
  });
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return text(new TextDecoder("utf-8").decode(bytes.subarray(3)), "utf-8-bom");
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return text(new TextDecoder("utf-16le").decode(bytes.subarray(2)), "utf-16le");
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return text(new TextDecoder("utf-16le").decode(swapPairs(bytes.subarray(2))), "utf-16be");
  }
  if (bytes.subarray(0, SNIFF_BYTES).includes(0)) return { kind: "binary" };
  try {
    return text(new TextDecoder("utf-8", { fatal: true }).decode(bytes), "utf-8");
  } catch {
    return text(Buffer.from(bytes).toString("latin1"), "latin1");
  }
}

/** Bytes of `content` in `encoding` (with the BOM the encoding implies). */
export function encodeText(content: string, encoding: FileEncoding): Uint8Array {
  switch (encoding) {
    case "utf-8":
      return Buffer.from(content, "utf8");
    case "utf-8-bom":
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(content, "utf8")]);
    case "utf-16le":
      return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, "utf16le")]);
    case "utf-16be":
      return Buffer.concat([Buffer.from([0xfe, 0xff]), swapPairs(Buffer.from(content, "utf16le"))]);
    case "latin1":
      return Buffer.from(content, "latin1");
  }
}

const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Writes `bytes` to `target` atomically: a temporary file next to it, then a rename over it (a reader
 * sees the old file or the new one, never half of it). On Windows the rename is retried a few times
 * while another process (an antivirus, an indexer) holds the target. `mode` is kept on POSIX.
 */
export async function atomicWrite(target: string, bytes: Uint8Array, mode?: number): Promise<void> {
  const temporary = join(dirname(target), `.${basename(target)}.${randomUUID().slice(0, 8)}.dsr-tmp`);
  await writeFile(temporary, bytes, { flag: "wx" });
  try {
    if (mode !== undefined && process.platform !== "win32") await chmod(temporary, mode & 0o7777);
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, target);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (attempt >= 5 || !RETRYABLE.has(code)) throw error;
        await new Promise((done) => setTimeout(done, 40 * (attempt + 1)));
      }
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
