/**
 * Where the pasted GitHub token lives: the OS keyring (Windows Credential Manager), service
 * `disruptive`, account `github-token`, the same entry the desktop vault uses (ADR 0001).
 *
 * Decision (issue 1.7.1): the ade-server reads and writes the Credential Manager itself, through
 * `bun:ffi` (`credentialManager.ts`). The alternative (the Rust shell handing the token to the
 * sidecar) would need a private channel for every change; with FFI the token never goes back to the
 * webview, never appears in a command line or an environment, and `github.setToken` can validate it
 * before saving. Off Windows there is no keyring yet: the store is "unavailable".
 *
 * The value is read once and kept in memory: a keyring call may take up to ~1 s (spike 0.5.4), and
 * Bun's FFI is synchronous.
 */
import { deleteCredential, readCredential, writeCredential } from "./credentialManager.ts";

export const KEYRING_SERVICE = "disruptive";
export const GITHUB_TOKEN_ACCOUNT = "github-token";

export class KeyringUnavailable extends Error {
  override readonly name = "KeyringUnavailable";
  constructor() {
    super("the OS keyring is not available on this platform");
  }
}

export interface TokenStore {
  /** `false` off Windows: `set` fails and `get` is always `null`. */
  readonly available: boolean;
  readonly get: () => Promise<string | null>;
  readonly set: (token: string) => Promise<void>;
  /** `false` when there was nothing to delete. */
  readonly delete: () => Promise<boolean>;
}

/** The pieces a keyring offers, so the cache can be tested with a fake. */
export interface KeyringBackend {
  readonly read: () => string | null;
  readonly write: (value: string) => void;
  readonly remove: () => boolean;
}

/** A `TokenStore` over a backend, with the value cached after the first read. */
export function cachedTokenStore(backend: KeyringBackend): TokenStore {
  let cache: { readonly value: string | null } | undefined;
  return {
    available: true,
    get: async () => {
      if (cache === undefined) {
        const value = backend.read();
        cache = { value: value?.trim() ? value.trim() : null };
      }
      return cache.value;
    },
    set: async (token) => {
      backend.write(token);
      cache = { value: token };
    },
    delete: async () => {
      const removed = backend.remove();
      cache = { value: null };
      return removed;
    },
  };
}

/** The Windows Credential Manager entry `github-token.disruptive`. */
export function credentialManagerTokenStore(account: string = GITHUB_TOKEN_ACCOUNT): TokenStore {
  return cachedTokenStore({
    read: () => readCredential(KEYRING_SERVICE, account),
    write: (value) => writeCredential(KEYRING_SERVICE, account, value),
    remove: () => deleteCredential(KEYRING_SERVICE, account),
  });
}

/** No keyring (Linux and macOS for now). */
export const unavailableTokenStore: TokenStore = {
  available: false,
  get: async () => null,
  set: async () => {
    throw new KeyringUnavailable();
  },
  delete: async () => false,
};

/** In memory (tests). */
export function memoryTokenStore(initial: string | null = null): TokenStore {
  let value = initial;
  return cachedTokenStore({
    read: () => value,
    write: (next) => {
      value = next;
    },
    remove: () => {
      const had = value !== null;
      value = null;
      return had;
    },
  });
}

/** The keyring of this platform. */
export function defaultTokenStore(platform: NodeJS.Platform = process.platform): TokenStore {
  return platform === "win32" ? credentialManagerTokenStore() : unavailableTokenStore;
}
