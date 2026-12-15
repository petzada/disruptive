// Estado das sessões de API e ACP no volume do bot (#165).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MSG_1, MSG_2, PROJECT_A, PROJECT_B, SESSION_A, SESSION_B } from "../testing/brains.ts";
import { Secret } from "./credentials.ts";
import { splitRoute } from "./failures.ts";
import { BrainStore } from "./store.ts";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "runner-brains-"));
  dirs.push(dir);
  return dir;
}

describe("BrainStore", () => {
  test("sobrevive ao reinício, com turnos inteiros e mensagens concluídas", () => {
    const dir = tempDir();
    const a = new BrainStore(dir);
    expect(a.plan(SESSION_A, PROJECT_A)).toEqual({ ok: true, sessionId: SESSION_A, projectId: PROJECT_A });
    a.bind(SESSION_A, PROJECT_A, "hist-1");
    a.complete(SESSION_A, MSG_1, { user: "oi", assistant: "olá" });
    const b = new BrainStore(dir);
    const plan = b.plan(SESSION_A.toUpperCase(), PROJECT_A, "hist-1");
    expect(plan.ok).toBe(true);
    expect(b.turns(SESSION_A)).toEqual([{ messageId: MSG_1, user: "oi", assistant: "olá" }]);
    expect(b.isCompleted(SESSION_A, MSG_1.toUpperCase())).toBe(true);
    expect(b.isCompleted(SESSION_A, MSG_2)).toBe(false);
    if (process.platform !== "win32") expect(statSync(join(dir, `${SESSION_A}.json`)).mode & 0o777).toBe(0o600);
  });

  test("recusa outro projeto, resumeId alheio e resumeId sem sessão", () => {
    const s = BrainStore.inMemory();
    s.bind(SESSION_A, PROJECT_A, "hist-1");
    expect(s.plan(SESSION_A, PROJECT_B)).toEqual({ ok: false, code: "project_mismatch" });
    expect(s.plan(SESSION_A, PROJECT_A, "hist-2")).toEqual({ ok: false, code: "session_mismatch" });
    expect(s.plan(SESSION_B, PROJECT_A, "hist-1")).toEqual({ ok: false, code: "resume_unavailable" });
    expect(s.plan("nao-e-uuid", PROJECT_A)).toEqual({ ok: false, code: "session_mismatch" });
  });

  test("reset começa uma sessão nova no mesmo projeto", () => {
    const s = BrainStore.inMemory();
    s.bind(SESSION_A, PROJECT_A, "acp-1");
    s.complete(SESSION_A, MSG_1);
    s.reset(SESSION_A);
    expect(s.resumeOf(SESSION_A)).toBeUndefined();
    expect(s.isCompleted(SESSION_A, MSG_1)).toBe(false);
    expect(s.plan(SESSION_A, PROJECT_B)).toEqual({ ok: false, code: "project_mismatch" });
  });

  test("arquivo corrompido falha fechado e nunca é sobrescrito", () => {
    const dir = tempDir();
    const file = join(dir, `${SESSION_A}.json`);
    writeFileSync(file, "{ isto não é json");
    const s = new BrainStore(dir);
    expect(s.plan(SESSION_A, PROJECT_A)).toEqual({ ok: false, code: "journal_unavailable" });
    s.bind(SESSION_A, PROJECT_A, "hist-1");
    expect(readFileSync(file, "utf8")).toBe("{ isto não é json");
    writeFileSync(join(dir, `${SESSION_B}.json`), JSON.stringify({ projectId: "x", turns: [], completed: [] }));
    expect(s.plan(SESSION_B, PROJECT_A)).toEqual({ ok: false, code: "journal_unavailable" });
  });
});

describe("Secret e rotas", () => {
  test("a chave nunca aparece ao virar texto ou JSON", () => {
    const secret = new Secret("sk-sintetica-123");
    expect(String(secret)).toBe("[segredo]");
    expect(JSON.stringify({ secret })).toBe('{"secret":"[segredo]"}');
    expect(`${secret}`).not.toContain("sk-");
    expect(secret.reveal()).toBe("sk-sintetica-123");
  });

  test("provider/model separa na primeira barra", () => {
    expect(splitRoute("openai/meta-llama/llama-4")).toEqual({ provider: "openai", model: "meta-llama/llama-4" });
    expect(splitRoute("Anthropic/claude-sonnet-5-5")).toEqual({ provider: "anthropic", model: "claude-sonnet-5-5" });
    for (const bad of ["sem-barra", "/x", "x/", "x/ y", "1abc/x"]) expect(splitRoute(bad)).toBeUndefined();
  });
});
