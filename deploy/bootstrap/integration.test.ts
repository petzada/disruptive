// Liga o teste de integração do bootstrap ao `bun test` quando pedido: DISRUPTIVE_BOOTSTRAP_IT=1 bun test deploy/bootstrap
// Precisa de Linux com Docker e constrói as imagens reais do bots-server e do runner. Sem a variável, fica pulado.
import { expect, test } from "bun:test";
import { join } from "node:path";

const enabled = process.env.DISRUPTIVE_BOOTSTRAP_IT === "1";

test.skipIf(!enabled)(
  "integration.sh instala com as imagens reais, faz login e repete sem duplicar a conta",
  () => {
    const result = Bun.spawnSync(["bash", join(import.meta.dir, "test", "integration.sh")], {
      stdout: "inherit",
      stderr: "inherit",
    });
    expect(result.exitCode).toBe(0);
  },
  45 * 60 * 1000,
);
