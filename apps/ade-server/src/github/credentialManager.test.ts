import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

import { deleteCredential, MAX_VALUE_UTF16, readCredential, writeCredential } from "./credentialManager.ts";
import { credentialManagerTokenStore, KEYRING_SERVICE, unavailableTokenStore } from "./keyring.ts";

const isWindows = process.platform === "win32";
/** Never the real `github-token`: a test account of the same service. */
const ACCOUNT = `disruptive-bun-test-${process.pid}`;

describe("Credential Manager (real, Windows only)", () => {
  // The Credential Manager exists only on Windows; Linux and macOS skip with this reason.
  test.skipIf(!isWindows)("write, read, overwrite and delete, with the desktop vault's shape", () => {
    const value = 'ghp_FAKE_ção ñ 漢字 🚀 "x" \\';
    deleteCredential(KEYRING_SERVICE, ACCOUNT);
    try {
      expect(readCredential(KEYRING_SERVICE, ACCOUNT)).toBeNull();
      writeCredential(KEYRING_SERVICE, ACCOUNT, value);
      expect(readCredential(KEYRING_SERVICE, ACCOUNT)).toBe(value);
      writeCredential(KEYRING_SERVICE, ACCOUNT, "ghp_FAKE_second");
      expect(readCredential(KEYRING_SERVICE, ACCOUNT)).toBe("ghp_FAKE_second");

      // Same target the Rust vault (keyring-core) uses: `<account>.disruptive`, local persistence.
      const listed = spawnSync("cmdkey", [`/list:${ACCOUNT}.${KEYRING_SERVICE}`], { encoding: "utf8" });
      expect(listed.stdout).toContain(`${ACCOUNT}.${KEYRING_SERVICE}`);
      expect(listed.stdout.includes("ghp_FAKE")).toBe(false);

      expect(deleteCredential(KEYRING_SERVICE, ACCOUNT)).toBe(true);
      expect(deleteCredential(KEYRING_SERVICE, ACCOUNT)).toBe(false);
      expect(readCredential(KEYRING_SERVICE, ACCOUNT)).toBeNull();
    } finally {
      deleteCredential(KEYRING_SERVICE, ACCOUNT);
    }
  });

  test.skipIf(!isWindows)("the token store survives a new store (a new process reads the same entry)", async () => {
    const account = `${ACCOUNT}-store`;
    const first = credentialManagerTokenStore(account);
    try {
      await first.set("ghp_FAKE_store");
      expect(await credentialManagerTokenStore(account).get()).toBe("ghp_FAKE_store");
      expect(await first.delete()).toBe(true);
      expect(await credentialManagerTokenStore(account).get()).toBeNull();
    } finally {
      deleteCredential(KEYRING_SERVICE, account);
    }
  });

  test("values over the Credential Manager limit are refused before any call", () => {
    expect(() => writeCredential(KEYRING_SERVICE, ACCOUNT, "x".repeat(MAX_VALUE_UTF16 + 1))).toThrow(/too long/);
  });

  test.skipIf(isWindows)("off Windows the keyring is unavailable", async () => {
    expect(() => readCredential(KEYRING_SERVICE, ACCOUNT)).toThrow(/Windows only/);
    expect(unavailableTokenStore.available).toBe(false);
    expect(await unavailableTokenStore.get()).toBeNull();
    await expect(unavailableTokenStore.set("ghp_FAKE")).rejects.toThrow();
  });
});
