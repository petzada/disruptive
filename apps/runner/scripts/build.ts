/**
 * Empacota o runner em `dist/main.js` e o servidor MCP local `disruptive-tools` em `dist/mcp-server.js` (alvo Bun).
 * A imagem leva só a pasta `dist`.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: [join(root, "src/main.ts"), join(root, "src/tools/mcp-server.ts")],
  outdir: dist,
  target: "bun",
  // Os dois na raiz de `dist`: `main.js` acha `mcp-server.js` ao lado dele.
  naming: "[name].[ext]",
  minify: { syntax: true, whitespace: true },
});
if (!result.success) {
  for (const message of result.logs) console.error(message);
  process.exit(1);
}
console.log("runner: dist/main.js e dist/mcp-server.js prontos");
