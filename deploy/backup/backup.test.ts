import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : Bun.which("bash");

function run(script: string) {
  if (!bash) throw new Error("Bash indisponível");
  const result = Bun.spawnSync([bash, script], {
    cwd: join(import.meta.dir, "test"),
    stdout: "inherit",
    stderr: "inherit",
  });
  expect(result.exitCode).toBe(0);
}

test.skipIf(!bash || !existsSync(bash))(
  "backup valida antes de publicar, conserva sete válidas e envia só o arquivo cifrado, sem expor credenciais",
  () => run("backup.sh"),
  90_000,
);

test.skipIf(process.env.DISRUPTIVE_BACKUP_IT !== "1")(
  "restaura em outro Postgres e lê o segredo sintético com a chave separada",
  () => run("integration.sh"),
  300_000,
);
