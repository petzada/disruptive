// Liga o teste de integração ao `bun test` quando pedido: DISRUPTIVE_COMPOSE_IT=1 bun test deploy/compose
// Precisa de Linux com Docker. Sem a variável, fica pulado (o CI e o Windows não sobem containers).
import { expect, test } from "bun:test";
import { join } from "node:path";

const enabled = process.env.DISRUPTIVE_COMPOSE_IT === "1";

test.skipIf(!enabled)(
  "integration.sh sobe o compose com imagens de teste e confere saúde, persistência e isolamento",
  () => {
    const result = Bun.spawnSync(["bash", join(import.meta.dir, "test", "integration.sh")], {
      stdout: "inherit",
      stderr: "inherit",
    });
    expect(result.exitCode).toBe(0);
  },
  15 * 60 * 1000,
);
