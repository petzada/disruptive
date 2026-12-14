/**
 * Empacota o servidor em `dist/main.js` e o comando do dono em `dist/bootstrap-owner.js` (alvo Bun) e copia as migrações para `dist/migrations`,
 * onde o código empacotado as procura (`import.meta.dir`). A imagem leva só a pasta `dist`.
 */
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";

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
console.log("bots-server: dist/main.js, dist/bootstrap-owner.js e dist/migrations prontos");
