import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { configureLogSink, LOG_RETENTION_DAYS, log, RotatingJsonLogSink } from "./log.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "disruptive-logs-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  configureLogSink(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("logs JSON rotacionados e sanitizados (M2-12, #188)", () => {
  test("rotação diária em UTC e retenção de 14 dias com relógio injetado", () => {
    const dir = makeTempDir();
    let current = new Date("2026-12-01T12:00:00.000Z");
    const sink = new RotatingJsonLogSink({ dir, retentionDays: LOG_RETENTION_DAYS, now: () => current });

    // Grava 16 dias seguidos: 2026-12-01 até 2026-12-16.
    for (let day = 1; day <= 16; day++) {
      const dd = String(day).padStart(2, "0");
      current = new Date(`2026-12-${dd}T15:30:00.000Z`);
      sink.write(JSON.stringify({ at: current.toISOString(), level: "info", msg: "tick", day }));
    }

    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(14);
    expect(files[0]).toBe("bots-server-2026-12-03.jsonl");
    expect(files.at(-1)).toBe("bots-server-2026-12-16.jsonl");

    // Cada linha gravada é JSON válido.
    const latest = readFileSync(join(dir, "bots-server-2026-12-16.jsonl"), "utf8").trim().split("\n");
    expect(latest).toHaveLength(1);
    expect(JSON.parse(latest[0] ?? "{}")).toMatchObject({ level: "info", msg: "tick", day: 16 });
  });

  test("sentinela: logs nunca contêm conteúdo de conversa, caminhos pessoais nem segredos", () => {
    const dir = makeTempDir();
    const fixed = new Date("2026-12-16T02:00:00.000Z");
    configureLogSink({ dir, now: () => fixed });

    const conversationSentinel = "SENTINELA_CONVERSA_SECRETA_991";
    const apiKeySentinel = "sk-SENTINELA_API_KEY_992";
    const bearerSentinel = "SENTINELA_BEARER_TOKEN_993";
    const dbPassSentinel = "SENTINELA_DB_PASS_994";
    const winPathSentinel = "C:\\Users\\sentinela-win\\Documents\\segredo.txt";
    const unixPathSentinel = "/home/sentinela-unix/.config/disruptive/key";

    log("info", `evento com ${apiKeySentinel} e Bearer ${bearerSentinel} e ${winPathSentinel}`, {
      botId: "bot-1",
      text: conversationSentinel,
      message: conversationSentinel,
      content: conversationSentinel,
      prompt: conversationSentinel,
      token: bearerSentinel,
      secret: apiKeySentinel,
      password: dbPassSentinel,
      databaseUrl: `postgres://app:${dbPassSentinel}@db:5432/disruptive`,
      filePath: winPathSentinel,
      note: `erro ao abrir ${unixPathSentinel} em postgres://app:${dbPassSentinel}@db/x`,
    });

    const content = readFileSync(join(dir, "bots-server-2026-12-16.jsonl"), "utf8");
    for (const sentinel of [
      conversationSentinel,
      apiKeySentinel,
      bearerSentinel,
      dbPassSentinel,
      "sentinela-win",
      "sentinela-unix",
    ]) {
      expect(content).not.toContain(sentinel);
    }

    const parsed = JSON.parse(content.trim()) as Record<string, unknown>;
    expect(parsed.botId).toBe("bot-1");
    expect(parsed.level).toBe("info");
    expect(parsed.text).toBeUndefined();
    expect(parsed.token).toBeUndefined();
    expect(parsed.password).toBeUndefined();
    expect(parsed.filePath).toBeUndefined();
    expect(parsed.msg).toContain("[redacted]");
    expect(parsed.note).toContain("[redacted]");
  });

  test("loadConfig lê LOG_DIR quando informado e omite quando ausente", () => {
    const url = "postgres://app:sintetica@db:5432/disruptive";
    expect(loadConfig({ DATABASE_URL: url }).logDir).toBeUndefined();
    expect(loadConfig({ DATABASE_URL: url, LOG_DIR: "/var/log/disruptive" }).logDir).toBe("/var/log/disruptive");
  });
});
