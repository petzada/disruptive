/**
 * Gera o `latest.json` do updater do Tauri a partir dos instaladores assinados.
 *
 * Uso: `bun scripts/updater-manifest.ts --bundle-dir <dir> --version 0.0.1 --tag v0.0.1 --repo dono/repo --out latest.json [--assets assets.json]`
 *
 * Espera em `<dir>` o resultado de um `tauri build` com `createUpdaterArtifacts`: `nsis/*-setup.exe(.sig)`
 * e `msi/*.msi(.sig)`. A plataforma `windows-x86_64` aponta para o NSIS (instala por usuário, sem
 * pedir administrador); `windows-x86_64-nsis` e `windows-x86_64-msi` ficam para quem instalou cada um.
 *
 * Com `--assets` (a lista `[{ id, name }]` dos assets já publicados no release da tag, de
 * `gh api repos/<repo>/releases/tags/<tag> --jq .assets`), cada URL aponta para a API do asset
 * (`https://api.github.com/repos/<repo>/releases/assets/<id>`): é o caminho que aceita o token de
 * leitura do app enquanto o repositório for privado (#139). Sem `--assets`, as URLs são as públicas
 * de download do release da tag.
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

/** Ids dos assets do release, pelo nome. */
export type AssetIds = ReadonlyMap<string, number>;

/** Lê a lista de assets da API do GitHub (`[{ id, name }]`). */
export function parseAssets(json: string): AssetIds {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) throw new Error("--assets: esperava a lista de assets do release");
  const ids = new Map<string, number>();
  for (const asset of parsed) {
    const { id, name } = (asset ?? {}) as { id?: unknown; name?: unknown };
    if (typeof id !== "number" || !Number.isSafeInteger(id) || typeof name !== "string") {
      throw new Error("--assets: cada asset precisa de id (número) e name");
    }
    ids.set(name, id);
  }
  return ids;
}

/** URL da API de um asset de release (a que aceita o token de leitura do app). */
export function assetApiUrl(repo: string, id: number): string {
  return `https://api.github.com/repos/${repo}/releases/assets/${id}`;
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
  assets?: AssetIds | undefined;
  now?: Date;
}): UpdaterManifest {
  const base = `https://github.com/${options.repo}/releases/download/${encodeURIComponent(options.tag)}`;
  const url = (installer: Installer): string => {
    const name = assetName(installer.file);
    if (options.assets === undefined) return `${base}/${encodeURIComponent(name)}`;
    const id = options.assets.get(name);
    if (id === undefined) throw new Error(`o asset ${name} não está no release ${options.tag}`);
    return assetApiUrl(options.repo, id);
  };
  const entry = (installer: Installer): PlatformEntry => ({ signature: installer.signature, url: url(installer) });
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
      assets: { type: "string" },
      out: { type: "string" },
    },
  });
  const bundleDir = values["bundle-dir"];
  const { version, tag, repo, out } = values;
  if (!bundleDir || !version || !tag || !repo || !out) {
    throw new Error(
      "uso: --bundle-dir <dir> --version <x.y.z> --tag <vx.y.z> --repo <dono/repo> --out <arquivo> [--assets <assets.json>]",
    );
  }
  const assets = values.assets === undefined ? undefined : parseAssets(readFileSync(values.assets, "utf8"));
  const manifest = buildManifest({ bundleDir, version, tag, repo, notes: values.notes, assets });
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    `${out}: ${Object.keys(manifest.platforms).join(", ")} (${assets ? "URLs da API dos assets" : "URLs públicas"})`,
  );
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`updater-manifest: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
