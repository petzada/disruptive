import { describe, expect, test } from "bun:test";
import { replaceJsonVersion, versionFromTag } from "./release-version.ts";

describe("release-version: versionFromTag", () => {
  test("aceita vX.Y.Z", () => {
    expect(versionFromTag("v0.0.1")).toBe("0.0.1");
    expect(versionFromTag("v1.20.300")).toBe("1.20.300");
  });

  test("aceita pré-release numérico", () => {
    expect(versionFromTag("v0.1.0-2")).toBe("0.1.0-2");
  });

  test("recusa tag sem v, incompleta ou com pré-release textual", () => {
    for (const tag of ["0.0.1", "v0.1", "v0.0.1-beta", "v01.0.0", "vx.y.z", ""]) {
      expect(() => versionFromTag(tag)).toThrow("tag inválida");
    }
  });

  test("recusa números que o .msi não aceita", () => {
    expect(() => versionFromTag("v256.0.0")).toThrow("255");
    expect(() => versionFromTag("v0.256.0")).toThrow("255");
    expect(() => versionFromTag("v0.0.65536")).toThrow("65535");
  });
});

describe("release-version: replaceJsonVersion", () => {
  test("troca só o primeiro version e mantém a formatação", () => {
    const source = '{\n  "name": "x",\n  "version": "0.0.0",\n  "deps": { "version": "9" }\n}\n';
    expect(replaceJsonVersion(source, "0.0.1")).toBe(
      '{\n  "name": "x",\n  "version": "0.0.1",\n  "deps": { "version": "9" }\n}\n',
    );
  });

  test("falha sem campo version", () => {
    expect(() => replaceJsonVersion('{ "name": "x" }', "0.0.1")).toThrow("version");
  });
});
