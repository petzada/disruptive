import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqlExecutor } from "./db/client.ts";
import { Maintenance } from "./maintenance.ts";

test("pausa persiste, inclui admissões em trânsito e só reabre com saúde", async () => {
  const dir = mkdtempSync(join(tmpdir(), "maintenance-"));
  try {
    const marker = join(dir, "paused");
    let gate = new Maintenance(marker);
    let busy = false;
    let ready = false;
    const sql: SqlExecutor = {
      async query<T>() {
        return busy ? [{} as T] : [];
      },
      async exec() {},
    };
    const control = (path: string) => gate.control(path, sql, async () => ready);
    const pending = Promise.withResolvers<number>();
    const turn = gate.admit(() => pending.promise);
    expect(await control("/pause")).toBe("paused");
    expect(await gate.admit(async () => 1)).toEqual({ ok: false, reason: "offline" });
    expect(await control("/idle")).toBe("busy");
    pending.resolve(2);
    expect(await turn).toBe(2);
    busy = true;
    expect(await control("/idle")).toBe("busy");
    busy = false;
    expect(await control("/idle")).toBe("idle");
    gate = new Maintenance(marker);
    expect(await control("/resume")).toBe("refused");
    expect(await control("/status")).toBe("paused");
    ready = true;
    expect(await control("/resume")).toBe("open");
    expect(await gate.admit(async () => 3)).toBe(3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
