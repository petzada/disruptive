/**
 * Windows Credential Manager through `bun:ffi` (`advapi32.dll`): the ade-server reads and writes the
 * pasted GitHub token itself, so the token never travels back to the webview, nor through the
 * command line or the environment of any process.
 *
 * The credential has the same shape the desktop vault writes (`apps/desktop/src-tauri/src/vault.rs`,
 * `keyring-core` + `windows-native-keyring-store`): generic credential, target `<account>.disruptive`,
 * user name `<account>`, persistence `Local` (this machine only), value in UTF-16LE. So
 * `vault_has("github-token")` in the desktop sees the token this module saves, and vice versa.
 *
 * Nothing here logs, and errors never carry the value.
 */
import { dlopen, FFIType, type Pointer, ptr, toArrayBuffer } from "bun:ffi";

/** `CRED_TYPE_GENERIC`. */
const CRED_TYPE_GENERIC = 1;
/** `CRED_PERSIST_LOCAL_MACHINE`. */
const CRED_PERSIST_LOCAL_MACHINE = 2;
/** `ERROR_NOT_FOUND`. */
const ERROR_NOT_FOUND = 1168;
/** `sizeof(CREDENTIALW)` on 64-bit Windows. */
const CREDENTIAL_SIZE = 80;
/** The Credential Manager keeps at most 2560 bytes per credential: 1280 UTF-16 units. */
export const MAX_VALUE_UTF16 = 1280;

export class CredentialManagerError extends Error {
  override readonly name = "CredentialManagerError";
}

type Libraries = ReturnType<typeof open>;
let libraries: Libraries | undefined;

function open() {
  const advapi32 = dlopen("advapi32.dll", {
    CredWriteW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CredReadW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    CredDeleteW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.i32 },
    CredFree: { args: [FFIType.ptr], returns: FFIType.void },
  });
  const kernel32 = dlopen("kernel32.dll", { GetLastError: { args: [], returns: FFIType.u32 } });
  return { cred: advapi32.symbols, lastError: kernel32.symbols.GetLastError };
}

function lib(): Libraries {
  if (process.platform !== "win32") throw new CredentialManagerError("Credential Manager is Windows only");
  libraries ??= open();
  return libraries;
}

/** NUL-terminated UTF-16 string. */
function wide(text: string): Uint16Array {
  const out = new Uint16Array(text.length + 1);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

const target = (service: string, account: string) => `${account}.${service}`;

/** Writes (or overwrites) the generic credential `<account>.<service>`. */
export function writeCredential(service: string, account: string, value: string): void {
  if (value.length > MAX_VALUE_UTF16) {
    throw new CredentialManagerError(`value too long (max ${MAX_VALUE_UTF16} UTF-16 units)`);
  }
  const { cred, lastError } = lib();
  const targetName = wide(target(service, account));
  const userName = wide(account);
  const empty = wide("");
  const blob = new Uint16Array(value.length);
  for (let i = 0; i < value.length; i++) blob[i] = value.charCodeAt(i);
  // Bun refuses `ptr()` of an empty buffer: an empty value goes with a 1-unit buffer and size 0.
  const blobBuffer = blob.length > 0 ? blob : new Uint16Array(1);

  const struct = new ArrayBuffer(CREDENTIAL_SIZE);
  const view = new DataView(struct);
  view.setUint32(0, 0, true); // Flags
  view.setUint32(4, CRED_TYPE_GENERIC, true); // Type
  view.setBigUint64(8, BigInt(ptr(targetName)), true); // TargetName
  view.setBigUint64(16, BigInt(ptr(empty)), true); // Comment
  // 24: LastWritten (ignored by CredWriteW)
  view.setUint32(32, blob.byteLength, true); // CredentialBlobSize
  view.setBigUint64(40, BigInt(ptr(blobBuffer)), true); // CredentialBlob
  view.setUint32(48, CRED_PERSIST_LOCAL_MACHINE, true); // Persist
  // 52: AttributeCount = 0, 56: Attributes = NULL
  view.setBigUint64(64, BigInt(ptr(empty)), true); // TargetAlias
  view.setBigUint64(72, BigInt(ptr(userName)), true); // UserName

  const ok = cred.CredWriteW(ptr(new Uint8Array(struct)), 0);
  const code = ok ? 0 : lastError();
  blob.fill(0);
  if (!ok) throw new CredentialManagerError(`CredWriteW failed (${code})`);
}

/** The value of `<account>.<service>`, or `null` when it does not exist. */
export function readCredential(service: string, account: string): string | null {
  const { cred, lastError } = lib();
  const targetName = wide(target(service, account));
  const out = new BigUint64Array(1);
  if (!cred.CredReadW(ptr(targetName), CRED_TYPE_GENERIC, 0, ptr(out))) {
    const code = lastError();
    if (code === ERROR_NOT_FOUND) return null;
    throw new CredentialManagerError(`CredReadW failed (${code})`);
  }
  const credential = Number(out[0]) as Pointer;
  try {
    const view = new DataView(toArrayBuffer(credential, 0, CREDENTIAL_SIZE));
    const size = view.getUint32(32, true);
    if (size === 0) return "";
    if (size % 2 !== 0) throw new CredentialManagerError("credential is not UTF-16 (value omitted)");
    const blobPointer = Number(view.getBigUint64(40, true)) as Pointer;
    const units = new Uint16Array(toArrayBuffer(blobPointer, 0, size).slice(0));
    let text = "";
    for (const unit of units) text += String.fromCharCode(unit);
    units.fill(0);
    return text;
  } finally {
    cred.CredFree(credential);
  }
}

/** Deletes `<account>.<service>`; `false` when there was nothing to delete. */
export function deleteCredential(service: string, account: string): boolean {
  const { cred, lastError } = lib();
  const targetName = wide(target(service, account));
  if (cred.CredDeleteW(ptr(targetName), CRED_TYPE_GENERIC, 0)) return true;
  const code = lastError();
  if (code === ERROR_NOT_FOUND) return false;
  throw new CredentialManagerError(`CredDeleteW failed (${code})`);
}
