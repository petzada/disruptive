/**
 * Compiles the server into a single executable in `dist/`, named with the Rust target triple
 * that Tauri's `externalBin` expects (`disruptive-ade-<triple>[.exe]`). Builds for the host.
 */
import { join } from "node:path";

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
const outfile = join(root, "dist", `disruptive-ade-${triple}${process.platform === "win32" ? ".exe" : ""}`);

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
