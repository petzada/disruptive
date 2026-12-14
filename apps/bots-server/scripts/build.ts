/**
 * Empacota o servidor em `dist/main.js` e o comando do dono em `dist/bootstrap-owner.js` (alvo Bun) e copia as migrações para `dist/migrations`,
 * onde o código empacotado as procura (`import.meta.dir`). A imagem leva só a pasta `dist`.
 */
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildWebAssets } from "../src/web/assets.ts";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: [join(root, "src/main.ts"), join(root, "src/bootstrap-owner.ts")],
  outdir: dist,
  target: "bun",
  minify: { syntax: true, whitespace: true },
});
if (!result.success) {
  for (const message of result.logs) console.error(message);
  process.exit(1);
}
cpSync(join(root, "src/db/migrations"), join(dist, "migrations"), { recursive: true });
// Página web do dono (#160): script e estilo prontos, lidos por `loadWebAssets` ao lado do main.js.
const web = await buildWebAssets();
mkdirSync(join(dist, "web"), { recursive: true });
writeFileSync(join(dist, "web/app.js"), web.script);
writeFileSync(join(dist, "web/app.css"), web.style);
console.log("bots-server: dist/main.js, dist/bootstrap-owner.js, dist/migrations e dist/web prontos");
