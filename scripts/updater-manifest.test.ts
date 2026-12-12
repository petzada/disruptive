import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildManifest } from "./updater-manifest.ts";

let bundleDir: string;

function put(relative: string, content = "x"): void {
  const path = join(bundleDir, relative);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

beforeEach(() => {
  bundleDir = mkdtempSync(join(tmpdir(), "updater-manifest-"));
});

afterEach(() => {
  rmSync(bundleDir, { recursive: true, force: true });
});

const options = () => ({
  bundleDir,
  version: "0.0.1",
  tag: "v0.0.1",
  repo: "dono/repo",
  now: new Date("2026-12-12T10:20:30.456Z"),
});

describe("updater-manifest", () => {
  test("monta o latest.json com NSIS como padrão e as assinaturas dos .sig", () => {
    put("nsis/disruptive_0.0.1_x64-setup.exe");
    put("nsis/disruptive_0.0.1_x64-setup.exe.sig", "SIG-NSIS\n");
    put("msi/disruptive_0.0.1_x64_en-US.msi");
    put("msi/disruptive_0.0.1_x64_en-US.msi.sig", "SIG-MSI");

    const manifest = buildManifest(options());

    expect(manifest.version).toBe("0.0.1");
    expect(manifest.pub_date).toBe("2026-12-12T10:20:30Z");
    const base = "https://github.com/dono/repo/releases/download/v0.0.1";
    expect(manifest.platforms["windows-x86_64"]).toEqual({
      signature: "SIG-NSIS",
      url: `${base}/disruptive_0.0.1_x64-setup.exe`,
    });
    expect(manifest.platforms["windows-x86_64-nsis"]).toEqual(manifest.platforms["windows-x86_64"]);
    expect(manifest.platforms["windows-x86_64-msi"]).toEqual({
      signature: "SIG-MSI",
      url: `${base}/disruptive_0.0.1_x64_en-US.msi`,
    });
  });

  test("falha sem o .sig (build sem createUpdaterArtifacts)", () => {
    put("nsis/disruptive_0.0.1_x64-setup.exe");
    put("msi/disruptive_0.0.1_x64_en-US.msi");
    expect(() => buildManifest(options())).toThrow("assinatura do updater não encontrada");
  });

  test("falha sem instalador", () => {
    expect(() => buildManifest(options())).toThrow("esperava 1 instalador");
  });
});
