import { describe, expect, test } from "bun:test";

import { createToolPolicy, decideTool, EMPTY_POLICY, isHostCommand } from "./policy.ts";

describe("tool policy", () => {
  test("the default policy blocks every tool", () => {
    for (const name of ["web.fetch", "git.push", "memory.search", "browser.open"]) {
      expect(decideTool(EMPTY_POLICY, name, {})).toEqual({ allowed: false, reason: "not_in_policy" });
    }
  });

  test("generic host commands are blocked even when nothing else would stop them", () => {
    for (const name of [
      "bash",
      "sh",
      "exec",
      "exec_command",
      "shell.run",
      "run_command",
      "run_code",
      "terminal",
      "host.exec",
      "install",
      "install_package",
      "update",
      "vnc.connect",
      "desktop.click",
      "docker.run",
      "ssh",
      "sudo",
      "machine.install",
    ]) {
      expect(isHostCommand(name)).toBe(true);
      expect(decideTool(EMPTY_POLICY, name, {})).toEqual({ allowed: false, reason: "host_command" });
    }
    expect(isHostCommand("web.fetch")).toBe(false);
    expect(isHostCommand("screenshot")).toBe(false);
  });

  test("a policy cannot allow a host command or a malformed name", () => {
    expect(() => createToolPolicy({ bash: {} })).toThrow();
    expect(() => createToolPolicy({ "host.exec": {} })).toThrow();
    expect(() => createToolPolicy({ "Web Fetch": {} })).toThrow();
  });

  test("an allowed tool still needs a plain object of arguments within the limit", () => {
    const policy = createToolPolicy({
      "web.fetch": { maxArgsChars: 50, validate: (args) => typeof args.url === "string" },
    });
    expect(decideTool(policy, "web.fetch", { url: "https://example.com" })).toEqual({ allowed: true });
    expect(decideTool(policy, "web.fetch", { url: 1 })).toEqual({ allowed: false, reason: "invalid_args" });
    expect(decideTool(policy, "web.fetch", ["https://example.com"])).toEqual({
      allowed: false,
      reason: "invalid_args",
    });
    expect(decideTool(policy, "web.fetch", null)).toEqual({ allowed: false, reason: "invalid_args" });
    expect(decideTool(policy, "web.fetch", { url: "x".repeat(60) })).toEqual({
      allowed: false,
      reason: "args_too_large",
    });
    expect(decideTool(policy, "Web.Fetch", {})).toEqual({ allowed: false, reason: "invalid_name" });
  });

  test("a validator that throws denies", () => {
    const policy = createToolPolicy({
      "web.fetch": {
        validate: () => {
          throw new Error("boom");
        },
      },
    });
    expect(decideTool(policy, "web.fetch", {})).toEqual({ allowed: false, reason: "invalid_args" });
  });
});
