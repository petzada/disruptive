import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : Bun.which("bash");

test.skipIf(!bash || !existsSync(bash))(
  "atualização exclusiva, pausa, dump, migrações, saúde e reversão",
  () => {
    if (!bash) throw new Error("Bash indisponível");
    const result = Bun.spawnSync([bash, "test.sh"], {
      cwd: import.meta.dir,
      stdout: "inherit",
      stderr: "inherit",
    });
    expect(result.exitCode).toBe(0);
  },
  90_000,
);
