// Liga o teste de integração do proxy de saída ao `bun test` quando pedido: DISRUPTIVE_EGRESS_IT=1 bun test deploy/egress
// Precisa de Linux com Docker. Sem a variável, fica pulado (o CI e o Windows não sobem containers).
import { expect, test } from "bun:test";
import { join } from "node:path";

const enabled = process.env.DISRUPTIVE_EGRESS_IT === "1";

test.skipIf(!enabled)(
  "integration.sh sobe o proxy e bots de teste e confere saída só pelo proxy, isolamento e falha fechada",
  () => {
    const result = Bun.spawnSync(["bash", join(import.meta.dir, "test", "integration.sh")], {
      stdout: "inherit",
      stderr: "inherit",
    });
    expect(result.exitCode).toBe(0);
  },
  15 * 60 * 1000,
);
