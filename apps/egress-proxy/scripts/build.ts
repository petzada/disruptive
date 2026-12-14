/** Empacota o proxy em `dist/main.js` e `dist/health.js` (alvo Bun). A imagem leva só a pasta `dist`. */
import { rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: [join(root, "src/main.ts"), join(root, "src/health.ts")],
  outdir: dist,
  target: "bun",
  minify: { syntax: true, whitespace: true },
});
if (!result.success) {
  for (const message of result.logs) console.error(message);
  process.exit(1);
}
console.log("egress-proxy: dist/main.js e dist/health.js prontos");
