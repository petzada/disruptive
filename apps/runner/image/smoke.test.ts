/**
 * Runs the smoke's helpers (image/smoke.sh with SMOKE_FUNCTIONS_ONLY=1) in a real POSIX shell, with fake CLIs on PATH.
 * Skipped where there is no `sh`.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const shell = Bun.which("sh");
const smokePath = join(import.meta.dir, "smoke.sh").replaceAll("\\", "/");

interface Run {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runHelper(script: string, fakes: Readonly<Record<string, string>>): Run {
  const dir = mkdtempSync(join(tmpdir(), "smoke-"));
  try {
    for (const [name, body] of Object.entries(fakes)) {
      writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const result = Bun.spawnSync(
      [shell as string, "-c", `FAKES="$(cd "$FAKES" && pwd)"; PATH="$FAKES:$PATH"; . "$SMOKE"; ${script}`],
      {
        env: { ...process.env, FAKES: dir.replaceAll("\\", "/"), SMOKE: smokePath, SMOKE_FUNCTIONS_ONLY: "1" },
      },
    );
    return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const version = (expected: string, body: string) =>
  runHelper(`expect_version fakecli ${expected} fakecli --version`, { fakecli: body });

describe.skipIf(!shell)("smoke helpers in sh", () => {
  test("a CLI that prints the version but exits 1 fails, without echoing its output", () => {
    const result = version("1.2.3", 'echo "1.2.3 saida-arbitraria"; exit 1');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("saiu com status 1");
    expect(result.stderr + result.stdout).not.toContain("saida-arbitraria");
  });

  test("a warning before the version fails (the insecure settings case)", () => {
    const result = version(
      "0.73.0",
      'echo "Security Warning: Skipping system settings file: File is insecure" >&2; echo 0.73.0',
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("Skipping");
  });

  test("another version, a longer version or no output fails", () => {
    expect(version("1.2.3", "echo 1.2.4").status).not.toBe(0);
    expect(version("1.2.3", "echo 1.2.30").status).not.toBe(0);
    expect(version("1.2.3", "echo").status).not.toBe(0);
  });

  test("the expected version on one line passes", () => {
    const result = version("2.1.346", 'echo "2.1.346 (CLI)"');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("smoke: fakecli 2.1.346");
  });

  test("ldd failures and missing libraries fail, without listing ldd's output", () => {
    const target = 'check_libs "$FAKES/chrome"';
    const chrome = "exit 0";
    const failing = runHelper(target, { chrome, ldd: "echo 'libprivada.so => /x'; exit 1" });
    expect(failing.status).not.toBe(0);
    expect(failing.stderr).toContain("ldd saiu com status 1");
    expect(failing.stderr).not.toContain("libprivada");
    const missing = runHelper(target, {
      chrome,
      ldd: "echo 'libnss3.so => not found'; echo 'libc.so.6 => /lib/libc.so.6'",
    });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("faltam 1 bibliotecas");
    expect(missing.stderr).not.toContain("libnss3");
    expect(runHelper(target, { chrome, ldd: "echo 'libc.so.6 => /lib/libc.so.6'" }).status).toBe(0);
  });
});
