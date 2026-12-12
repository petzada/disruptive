import { describe, expect, test } from "bun:test";

import { POWERSHELL_UTF8_SETUP, resolveDefaultShell, terminalEnv } from "./shell.ts";

// DIAGNÓSTICO TEMPORÁRIO (CI Linux): remover antes do merge.
if (process.env.CI && process.platform !== "win32") {
  console.error(`[diag] loaded ${import.meta.path} at ${new Date().toISOString()}`);
  setTimeout(() => {
    console.error(`[diag] watchdog fired in ${import.meta.path}`);
    process.exit(3);
  }, 240_000).unref();
}

const which = (found: Record<string, string>) => (command: string) => found[command] ?? null;

describe("resolveDefaultShell", () => {
  test("Windows prefers PowerShell 7 and sets it to UTF-8", () => {
    const shell = resolveDefaultShell("win32", {}, which({ pwsh: "C:\\pwsh\\pwsh.exe", "powershell.exe": "x" }));
    expect(shell).toEqual({
      shell: "C:\\pwsh\\pwsh.exe",
      args: ["-NoLogo", "-NoExit", "-Command", POWERSHELL_UTF8_SETUP],
    });
  });

  test("Windows falls back to Windows PowerShell, even off the PATH", () => {
    expect(resolveDefaultShell("win32", {}, which({ "powershell.exe": "C:\\ps.exe" })).shell).toBe("C:\\ps.exe");
    expect(resolveDefaultShell("win32", { SystemRoot: "D:\\Win" }, which({})).shell).toBe(
      "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });

  test("POSIX uses $SHELL, then bash, then /bin/sh", () => {
    expect(resolveDefaultShell("linux", { SHELL: "/bin/zsh" }, which({}))).toEqual({ shell: "/bin/zsh", args: [] });
    expect(resolveDefaultShell("linux", {}, which({ bash: "/usr/bin/bash" })).shell).toBe("/usr/bin/bash");
    expect(resolveDefaultShell("darwin", {}, which({})).shell).toBe("/bin/sh");
  });
});

describe("terminalEnv", () => {
  test("drops the server's variables and sets the terminal ones", () => {
    const env = terminalEnv({
      Path: "C:\\bin",
      ADE_TOKEN: "abc",
      Ade_Data_Dir: "x",
      DISRUPTIVE_ANYTHING: "y",
      TMUX: "/tmp/t",
      term: "dumb",
      UNDEFINED: undefined,
    });
    expect(env).toEqual({
      Path: "C:\\bin",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "disruptive",
    });
  });
});
