// DIAGNÓSTICO TEMPORÁRIO (CI Linux): remover antes do merge.
import { expect, test } from "bun:test";

test.skipIf(process.platform === "win32" || !process.env.CI || !!process.env.DSR_INNER)("linux driver", async () => {
  for (const file of ["./src/terminal/TerminalManager.integration.test.ts", "./src/terminal/rpc.test.ts"]) {
    const proc = Bun.spawn(["timeout", "-s", "KILL", "100", process.execPath, "test", file], {
      cwd: `${import.meta.dir}/../..`,
      env: { ...process.env, DSR_INNER: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    console.error(`===== ${file} exit=${code}\n${out}\n${err}`);
    expect(code).toBe(0);
  }
}, 250_000);
