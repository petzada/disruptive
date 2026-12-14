// Processo real da CLI (#164): toda linha do stdout chega antes da saída, mesmo num processo curto.
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";

import { bunSpawnCli } from "./process.ts";

test("processo curto: o result impresso logo antes de sair chega antes do onExit", async () => {
  const events: string[] = [];
  const script = [
    "const lines = [];",
    "for (let i = 0; i < 200; i++) lines.push(JSON.stringify({ type: 'stream_event', i }));",
    "lines.push(JSON.stringify({ type: 'result', is_error: true }));",
    "process.stdout.write(lines.join('\\n') + '\\n');",
    "process.exit(0);",
  ].join("\n");
  const exited = new Promise<number | null>((resolve) => {
    bunSpawnCli({
      command: process.execPath,
      args: ["-e", script],
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? "" },
      onLine: (line) => events.push(line),
      onExit: (code) => {
        events.push("exit");
        resolve(code);
      },
    });
  });
  expect(await exited).toBe(0);
  expect(events).toHaveLength(202);
  expect(events.at(-2)).toContain('"result"');
  expect(events.at(-1)).toBe("exit");
});
