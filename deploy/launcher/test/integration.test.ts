// Liga a integração do launcher ao `bun test` quando pedido: DISRUPTIVE_LAUNCHER_IT=1 bun test deploy/launcher
// Precisa de Linux com Docker. Sem a variável, fica pulado (o CI e o Windows não sobem containers).
import { expect, test } from "bun:test";
import { join } from "node:path";

const enabled = process.env.DISRUPTIVE_LAUNCHER_IT === "1";

test.skipIf(!enabled)(
  "integration.sh sobe proxy, entrada de máquina, launcher e runners reais e confere isolamento, volume e recuperação",
  () => {
    const result = Bun.spawnSync(["bash", join(import.meta.dir, "integration.sh")], {
      stdout: "inherit",
      stderr: "inherit",
    });
    expect(result.exitCode).toBe(0);
  },
  60 * 60 * 1000,
);
