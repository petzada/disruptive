// Diário de sessões do runner (#164): ids canônicos, vínculo exclusivo e falha fechada.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionJournal } from "./journal.ts";

const CLI_A = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION_A = "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b";
const SESSION_B = "1d0f9c8b-2e3f-4a41-9b5c-6d7e8f9a0b1c";
const PROJECT_A = "3b1f5e2d-4c6a-4d8e-9f0a-1b2c3d4e5f60";
const PROJECT_B = "4c2a6f3e-5d7b-4e9f-8a1b-2c3d4e5f6a71";
const MSG = "c1000000-0000-4000-8000-000000000001";

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "runner-journal-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function bound(j: SessionJournal, sessionId: string, projectId: string, resumeId?: string) {
  const b = j.plan(sessionId, projectId, resumeId);
  if (b.ok) j.commit(b);
  return b;
}

describe("SessionJournal", () => {
  test("persiste no volume com 0600 e sobrevive a um reinício, com os estados das mensagens", () => {
    withDir((dir) => {
      const file = join(dir, "state", "sessions.json");
      const j = new SessionJournal(
        file,
        () => 1,
        () => CLI_A.toUpperCase(),
      );
      expect(bound(j, SESSION_A, PROJECT_A)).toEqual({
        ok: true,
        sessionId: SESSION_A,
        projectId: PROJECT_A,
        cliSession: CLI_A,
        resume: false,
      });
      expect(j.markCreated(SESSION_A, CLI_A.toUpperCase())).toBe(true);
      j.markMessage(SESSION_A, MSG.toUpperCase(), "accepted");
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
      const again = new SessionJournal(file);
      expect(again.broken).toBe(false);
      expect(again.messageState(SESSION_A, MSG)).toBe("accepted");
      again.markMessage(SESSION_A, MSG, "completed");
      // Concluída nunca volta a aceita.
      again.markMessage(SESSION_A, MSG, "accepted");
      expect(new SessionJournal(file).messageState(SESSION_A, MSG)).toBe("completed");
      expect(again.plan(SESSION_A, PROJECT_A)).toMatchObject({ ok: true, cliSession: CLI_A, resume: true });
    });
  });

  test("plan não grava nada; só commit grava", () => {
    withDir((dir) => {
      const file = join(dir, "sessions.json");
      const j = new SessionJournal(
        file,
        () => 1,
        () => CLI_A,
      );
      expect(j.plan(SESSION_A, PROJECT_A).ok).toBe(true);
      expect(() => readFileSync(file)).toThrow();
      expect(j.projectOf(SESSION_A)).toBeUndefined();
    });
  });

  test("o id da CLI de uma sessão, em qualquer grafia, não serve a outra sessão nem a outro projeto", () => {
    const j = SessionJournal.inMemory(
      () => 1,
      () => CLI_A,
    );
    bound(j, SESSION_A, PROJECT_A);
    j.markCreated(SESSION_A, CLI_A);
    expect(j.plan(SESSION_B, PROJECT_B, CLI_A.toUpperCase())).toEqual({ ok: false, code: "project_mismatch" });
    expect(j.plan(SESSION_B, PROJECT_A, CLI_A.toUpperCase())).toEqual({ ok: false, code: "session_mismatch" });
    expect(j.plan(SESSION_A, PROJECT_B)).toEqual({ ok: false, code: "project_mismatch" });
    expect(j.plan(SESSION_A.toUpperCase(), PROJECT_A.toUpperCase(), CLI_A.toUpperCase())).toMatchObject({
      ok: true,
      sessionId: SESSION_A,
      projectId: PROJECT_A,
      cliSession: CLI_A,
    });
    expect(j.plan(SESSION_A, PROJECT_A, "não-é-uuid")).toEqual({ ok: false, code: "resume_unavailable" });
  });

  test("markCreated recusa outro id", () => {
    const j = SessionJournal.inMemory(
      () => 1,
      () => CLI_A,
    );
    bound(j, SESSION_A, PROJECT_A);
    expect(j.markCreated(SESSION_A, "bbbbbbbb-0000-4000-8000-000000000002")).toBe(false);
    expect(j.plan(SESSION_A, PROJECT_A)).toMatchObject({ resume: false });
  });

  test.each([
    ["JSON quebrado", "{não é json"],
    ["tipo errado", "[]"],
    ["entrada inválida", JSON.stringify({ [SESSION_A]: { projectId: "x" } })],
    ["id fora do formato canônico", JSON.stringify({ [SESSION_A.toUpperCase()]: {} })],
  ])("diário corrompido (%s) falha fechado e nunca é sobrescrito", (_name, content) => {
    withDir((dir) => {
      const file = join(dir, "sessions.json");
      writeFileSync(file, content);
      const j = new SessionJournal(
        file,
        () => 1,
        () => CLI_A,
      );
      expect(j.broken).toBe(true);
      expect(j.plan(SESSION_A, PROJECT_A)).toEqual({ ok: false, code: "journal_unavailable" });
      j.markMessage(SESSION_A, MSG, "completed");
      expect(readFileSync(file, "utf8")).toBe(content);
    });
  });

  test("diário ilegível (uma pasta no lugar do arquivo) falha fechado", () => {
    withDir((dir) => {
      const file = join(dir, "sessions.json");
      mkdirSync(file);
      expect(new SessionJournal(file).plan(SESSION_A, PROJECT_A)).toEqual({ ok: false, code: "journal_unavailable" });
    });
  });

  test("arquivo ausente começa vazio", () => {
    withDir((dir) => {
      expect(new SessionJournal(join(dir, "nada.json")).broken).toBe(false);
    });
  });
});
