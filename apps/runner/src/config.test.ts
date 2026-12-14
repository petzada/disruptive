import { describe, expect, test } from "bun:test";

import { ConfigError, CREDENTIAL_ENV, CREDENTIAL_FILE_ENV, loadConfig, scrubEnv } from "./config.ts";
import { BOT_ID, CREDENTIAL, INSTANCE_ID } from "./testing/fakes.ts";

const base = {
  DISRUPTIVE_MACHINE_URL: "ws://bots-server:3001/api/machines/connect",
  DISRUPTIVE_INSTANCE_ID: INSTANCE_ID,
  DISRUPTIVE_BOT_ID: BOT_ID,
  [CREDENTIAL_ENV]: CREDENTIAL,
};

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) {
      // The message never carries the value.
      expect(error.message).not.toContain(CREDENTIAL);
      return error.code;
    }
    throw error;
  }
  return undefined;
}

describe("runner configuration", () => {
  test("reads a valid environment", () => {
    expect(loadConfig(base)).toEqual({
      url: "ws://bots-server:3001/api/machines/connect",
      instanceId: INSTANCE_ID,
      botId: BOT_ID,
      credential: CREDENTIAL,
    });
  });

  test("the credential may come from a file, not from both places", () => {
    const fromFile = { ...base, [CREDENTIAL_ENV]: undefined, [CREDENTIAL_FILE_ENV]: "/run/secrets/machine" };
    expect(loadConfig(fromFile, () => `${CREDENTIAL}\n`).credential).toBe(CREDENTIAL);
    expect(codeOf(() => loadConfig({ ...base, [CREDENTIAL_FILE_ENV]: "/x" }, () => CREDENTIAL))).toBe(
      "ambiguous_credential",
    );
    expect(
      codeOf(() =>
        loadConfig(fromFile, () => {
          throw new Error("ENOENT");
        }),
      ),
    ).toBe("unreadable_credential");
  });

  test("refuses URLs that would leak the credential or leave the internal network unprotected", () => {
    const url = (value: string) => codeOf(() => loadConfig({ ...base, DISRUPTIVE_MACHINE_URL: value }));
    expect(url("http://bots-server/api/machines/connect")).toBe("invalid_url");
    expect(url("wss://user:pass@bots.example/api/machines/connect")).toBe("invalid_url");
    expect(url("wss://bots.example/api/machines/connect?token=abc")).toBe("invalid_url");
    expect(url("wss://bots.example/api/v1/events")).toBe("invalid_url");
    expect(url("ws://bots.example.com/api/machines/connect")).toBe("insecure_url");
    expect(url("ws://192.0.2.10/api/machines/connect")).toBe("insecure_url");
    expect(url("wss://bots.example.com/api/machines/connect")).toBeUndefined();
  });

  test("refuses missing or malformed identities and credentials", () => {
    expect(codeOf(() => loadConfig({ ...base, DISRUPTIVE_BOT_ID: undefined }))).toBe("missing_bot_id");
    expect(codeOf(() => loadConfig({ ...base, DISRUPTIVE_BOT_ID: "bot-1" }))).toBe("invalid_bot_id");
    expect(codeOf(() => loadConfig({ ...base, DISRUPTIVE_INSTANCE_ID: "" }))).toBe("missing_instance_id");
    expect(codeOf(() => loadConfig({ ...base, [CREDENTIAL_ENV]: undefined }))).toBe("missing_credential");
    expect(codeOf(() => loadConfig({ ...base, [CREDENTIAL_ENV]: "curta" }))).toBe("invalid_credential");
    expect(codeOf(() => loadConfig({ ...base, [CREDENTIAL_ENV]: `${CREDENTIAL} com espaço` }))).toBe(
      "invalid_credential",
    );
  });

  test("scrubEnv removes the credential variables", () => {
    const env: Record<string, string | undefined> = { ...base, [CREDENTIAL_FILE_ENV]: "/x", KEEP: "1" };
    scrubEnv(env);
    expect(env[CREDENTIAL_ENV]).toBeUndefined();
    expect(env[CREDENTIAL_FILE_ENV]).toBeUndefined();
    expect(env.KEEP).toBe("1");
  });
});
