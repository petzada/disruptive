import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { tokenMatches } from "./auth.ts";
import { ConfigError, defaultDataDir, loadConfig } from "./config.ts";

const TOKEN = "0123456789abcdef".repeat(4);

describe("loadConfig", () => {
  test("reads flags, binds to loopback and derives the log dir", () => {
    const config = loadConfig(["--port", "4321", "--token", TOKEN, "--data-dir", "/tmp/d"], {});
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(4321);
    expect(config.token).toBe(TOKEN);
    expect(config.tokenGenerated).toBe(false);
    expect(config.logDir).toBe(join("/tmp/d", "logs"));
  });

  test("falls back to the environment variables", () => {
    const config = loadConfig([], { ADE_PORT: "5000", ADE_TOKEN: TOKEN, ADE_DATA_DIR: "/tmp/e" });
    expect(config.port).toBe(5000);
    expect(config.token).toBe(TOKEN);
    expect(config.dataDir).toBe("/tmp/e");
  });

  test("generates a token in dev and requires one in production", () => {
    const dev = loadConfig([], {});
    expect(dev.tokenGenerated).toBe(true);
    expect(dev.token).toMatch(/^[0-9a-f]{64}$/);
    expect(dev.port).toBe(0);
    expect(() => loadConfig([], { NODE_ENV: "production" })).toThrow(ConfigError);
  });

  test("rejects bad ports and tokens", () => {
    expect(() => loadConfig(["--port", "70000", "--token", TOKEN], {})).toThrow(ConfigError);
    expect(() => loadConfig(["--port", "abc", "--token", TOKEN], {})).toThrow(ConfigError);
    expect(() => loadConfig(["--token", "short"], {})).toThrow(ConfigError);
  });

  test("default data dir per platform", () => {
    expect(defaultDataDir({ LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" }, "win32", "C:\\Users\\x")).toBe(
      join("C:\\Users\\x\\AppData\\Local", "disruptive"),
    );
    expect(defaultDataDir({ XDG_DATA_HOME: "/xdg" }, "linux", "/home/x")).toBe(join("/xdg", "disruptive"));
    expect(defaultDataDir({}, "linux", "/home/x")).toBe(join("/home/x", ".local", "share", "disruptive"));
  });
});

describe("tokenMatches", () => {
  test("accepts only the exact token", () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches(TOKEN.toUpperCase(), TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN.slice(1), TOKEN)).toBe(false);
    expect(tokenMatches("", TOKEN)).toBe(false);
    expect(tokenMatches(null, TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
  });
});
