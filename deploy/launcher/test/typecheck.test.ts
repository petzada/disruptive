// deploy/launcher não é um workspace: o typecheck estrito dele roda aqui, junto do `bun run check`.
import { expect, test } from "bun:test";
import { join } from "node:path";

test("deploy/launcher passa no tsc estrito", () => {
  const root = join(import.meta.dir, "..", "..", "..");
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  const result = Bun.spawnSync(["bun", tsc, "--noEmit", "-p", join(import.meta.dir, "..", "tsconfig.json")], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) console.error(result.stdout.toString());
  expect(result.exitCode).toBe(0);
}, 120_000);
