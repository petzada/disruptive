/**
 * Gera o `latest.json` do updater do Tauri a partir dos instaladores assinados.
 *
 * Uso: `bun scripts/updater-manifest.ts --bundle-dir <dir> --version 0.0.1 --tag v0.0.1 --repo dono/repo --out latest.json`
 *
 * Espera em `<dir>` o resultado de um `tauri build` com `createUpdaterArtifacts`: `nsis/*-setup.exe(.sig)`
 * e `msi/*.msi(.sig)`. A plataforma `windows-x86_64` aponta para o NSIS (instala por usuário, sem
 * pedir administrador); `windows-x86_64-nsis` e `windows-x86_64-msi` ficam para quem instalou cada um.
 * As URLs apontam para os assets do GitHub Release da tag.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

export type PlatformEntry = { signature: string; url: string };
export type UpdaterManifest = {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, PlatformEntry>;
};

type Installer = { kind: "nsis" | "msi"; file: string; signature: string };

/** Acha o único instalador assinado de um tipo em `<bundleDir>/<kind>/`. */
export function findInstaller(bundleDir: string, kind: Installer["kind"]): Installer {
  const dir = join(bundleDir, kind);
  const suffix = kind === "nsis" ? "-setup.exe" : ".msi";
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(suffix)) : [];
  if (files.length !== 1) {
    throw new Error(`esperava 1 instalador *${suffix} em ${dir}, achei ${files.length}`);
  }
  const file = join(dir, files[0] as string);
  const sigPath = `${file}.sig`;
  if (!existsSync(sigPath)) {
    throw new Error(`assinatura do updater não encontrada: ${sigPath} (o build rodou com createUpdaterArtifacts?)`);
  }
  const signature = readFileSync(sigPath, "utf8").trim();
  if (signature === "") {
    throw new Error(`assinatura vazia: ${sigPath}`);
  }
  return { kind, file, signature };
}

/** Nome do asset no GitHub Release: o GitHub troca espaços por pontos. */
export function assetName(file: string): string {
  return basename(file).replace(/ /g, ".");
}

export function buildManifest(options: {
  bundleDir: string;
  version: string;
  tag: string;
  repo: string;
  notes?: string | undefined;
  now?: Date;
}): UpdaterManifest {
  const base = `https://github.com/${options.repo}/releases/download/${encodeURIComponent(options.tag)}`;
  const entry = (installer: Installer): PlatformEntry => ({
    signature: installer.signature,
    url: `${base}/${encodeURIComponent(assetName(installer.file))}`,
  });
  const nsis = entry(findInstaller(options.bundleDir, "nsis"));
  const msi = entry(findInstaller(options.bundleDir, "msi"));
  return {
    version: options.version,
    notes: options.notes ?? `disruptive ${options.version}`,
    pub_date: (options.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, "Z"),
    platforms: {
      "windows-x86_64": nsis,
      "windows-x86_64-nsis": nsis,
      "windows-x86_64-msi": msi,
    },
  };
}

function main(): void {
  const { values } = parseArgs({
    options: {
      "bundle-dir": { type: "string" },
      version: { type: "string" },
      tag: { type: "string" },
      repo: { type: "string" },
      notes: { type: "string" },
      out: { type: "string" },
    },
  });
  const bundleDir = values["bundle-dir"];
  const { version, tag, repo, out } = values;
  if (!bundleDir || !version || !tag || !repo || !out) {
    throw new Error("uso: --bundle-dir <dir> --version <x.y.z> --tag <vx.y.z> --repo <dono/repo> --out <arquivo>");
  }
  const manifest = buildManifest({ bundleDir, version, tag, repo, notes: values.notes });
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`${out}: ${Object.keys(manifest.platforms).join(", ")}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`updater-manifest: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
