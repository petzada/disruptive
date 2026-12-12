// Compila o bench para Windows x64 e monta dist/ como seria a pasta do sidecar:
//   dist/bench.exe
//   dist/node_modules/...   (só o necessário para a variante fff-sidecar)
import { cpSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const build = Bun.spawnSync(
  ["bun", "build", "--compile", "--target=bun-windows-x64", "src/bench.ts", "--outfile", join(dist, "bench.exe")],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

// Pacotes de runtime do fff-node no Windows x64: o JS, a ponte FFI (addon .node) e a DLL em Rust.
const RUNTIME_PACKAGES = [
  "@ff-labs/fff-node",
  "@ff-labs/fff-bin-win32-x64",
  "ffi-rs",
  "@yuuang/ffi-rs-win32-x64-msvc",
];
let bytes = 0;
const sizeOf = (path: string): number => {
  const st = statSync(path);
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const entry of new Bun.Glob("**/*").scanSync({ cwd: path, onlyFiles: true })) {
    total += statSync(join(path, entry)).size;
  }
  return total;
};
for (const pkg of RUNTIME_PACKAGES) {
  const from = join(root, "node_modules", pkg);
  const to = join(dist, "node_modules", pkg);
  cpSync(from, to, { recursive: true, dereference: true });
  bytes += sizeOf(to);
}
// O ffi-rs procura primeiro `./ffi-rs.win32-x64-msvc.node` na própria pasta. No binário
// compilado, o Bun 1.4.5 não resolve o pacote @yuuang/* (o "main" dele é um .node),
// então o addon vai também para dentro de ffi-rs/.
const addon = "ffi-rs.win32-x64-msvc.node";
cpSync(join(dist, "node_modules", "@yuuang/ffi-rs-win32-x64-msvc", addon), join(dist, "node_modules", "ffi-rs", addon));
bytes += statSync(join(dist, "node_modules", "ffi-rs", addon)).size;

const exeBytes = statSync(join(dist, "bench.exe")).size;
console.log(`bench.exe: ${(exeBytes / 1024 / 1024).toFixed(1)} MB`);
console.log(`node_modules do fff (sidecar): ${(bytes / 1024 / 1024).toFixed(1)} MB em ${RUNTIME_PACKAGES.length} pacotes`);
