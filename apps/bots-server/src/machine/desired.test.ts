// Estado desejado no volume da entrada de máquina (correção 1 da #163).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DesiredStateError, fileDesiredState, parseDesired, serializeDesired } from "./desired.ts";

const BOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
const OTHER = "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b";

describe("estado desejado", () => {
  test("grava e lê de volta; arquivo ausente é vazio; só ids e flags", () => {
    const dir = mkdtempSync(join(tmpdir(), "desired-"));
    try {
      const path = join(dir, "sub", "desired.json");
      const state = fileDesiredState(path);
      expect(state.load()).toEqual(new Map());
      state.save(
        new Map([
          [BOT, true],
          [OTHER, false],
        ]),
      );
      expect(fileDesiredState(path).load()).toEqual(
        new Map([
          [BOT, true],
          [OTHER, false],
        ]),
      );
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ v: 1, bots: { [OTHER]: false, [BOT]: true } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("arquivo fora do formato é recusado", () => {
    for (const raw of ['{"v":2,"bots":{}}', '{"v":1,"bots":{"x":true}}', `{"v":1,"bots":{"${BOT}":"sim"}}`, "[]"]) {
      expect(() => parseDesired(raw)).toThrow(DesiredStateError);
    }
    expect(() => parseDesired("{")).toThrow();
    const dir = mkdtempSync(join(tmpdir(), "desired-"));
    try {
      const path = join(dir, "desired.json");
      writeFileSync(path, "lixo");
      expect(() => fileDesiredState(path).load()).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(serializeDesired(new Map([[BOT, true]]))).toBe(`{"v":1,"bots":{"${BOT}":true}}`);
  });
});
