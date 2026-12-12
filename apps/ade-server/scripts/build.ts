/**
 * Compiles the server into a single executable in `dist/`, named with the Rust target triple
 * that Tauri's `externalBin` expects (`disruptive-ade-<triple>[.exe]`). Builds for the host.
 *
 * The file search engine (`@ff-labs/fff-node`) stays out of the executable (spike 0.5.2): its JS, the
 * `ffi-rs` bridge and the native `fff_c` library are copied to `dist/node_modules/`, which Tauri ships
 * beside the sidecar (`bundle.resources` in `apps/desktop/src-tauri/tauri.conf.json`).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const TRIPLES: Record<string, string> = {
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
};

const host = `${process.platform}-${process.arch}`;
const triple = TRIPLES[host];
if (triple === undefined) {
  console.error(`ade-server: plataforma sem alvo de build: ${host}`);
  process.exit(1);
}

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
const outfile = join(dist, `disruptive-ade-${triple}${process.platform === "win32" ? ".exe" : ""}`);

const proc = Bun.spawn(
  [process.execPath, "build", "--compile", "--minify", join(root, "src", "main.ts"), "--outfile", outfile],
  {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  },
);
const code = await proc.exited;
if (code !== 0) process.exit(code);
console.log(`ade-server: ${outfile}`);

// ---- fff runtime beside the executable ----

/** Folder of an installed package, resolved from `fromDir` (or `undefined` when not installed). */
const packageDir = (name: string, fromDir: string): string | undefined => {
  try {
    return dirname(createRequire(join(fromDir, "noop.js")).resolve(`${name}/package.json`));
  } catch {
    return undefined;
  }
};

/** Native packages a package may use, only for this architecture (`-x64`, `-arm64`). */
const optionalDependencies = (dir: string): string[] =>
  Object.keys(
    (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { optionalDependencies?: Record<string, string> })
      .optionalDependencies ?? {},
  ).filter((name) => name.includes(`-${process.arch}`));

const modules = join(dist, "node_modules");
rmSync(modules, { recursive: true, force: true });
const copy = (name: string, from: string) => {
  const to = join(modules, ...name.split("/"));
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, dereference: true });
  return to;
};

const fffNode = packageDir("@ff-labs/fff-node", root);
const ffiRs = fffNode === undefined ? undefined : packageDir("ffi-rs", fffNode);
if (fffNode === undefined || ffiRs === undefined) {
  console.error("ade-server: @ff-labs/fff-node não está instalado (rode bun install)");
  process.exit(1);
}
copy("@ff-labs/fff-node", fffNode);
const ffiRsCopy = copy("ffi-rs", ffiRs);
// The native packages of this platform: only the ones bun installed resolve.
let natives = 0;
for (const name of optionalDependencies(fffNode)) {
  const dir = packageDir(name, fffNode);
  if (dir === undefined) continue;
  copy(name, dir);
  natives++;
}
for (const name of optionalDependencies(ffiRs)) {
  const dir = packageDir(name, ffiRs);
  if (dir === undefined) continue;
  copy(name, dir);
  // `ffi-rs` first looks for its addon in its own folder. In a compiled binary, Bun 1.4.5 does not
  // resolve these packages (their `main` is a `.node`), so the addon goes there too.
  for (const file of readdirSync(dir)) {
    if (file.endsWith(".node")) cpSync(join(dir, file), join(ffiRsCopy, file));
  }
  natives++;
}
if (natives < 2 || !existsSync(join(modules, "@ff-labs", "fff-node", "dist", "index.cjs"))) {
  console.error(`ade-server: runtime nativo do fff incompleto para ${host}`);
  process.exit(1);
}
console.log(`ade-server: fff em ${modules}`);
