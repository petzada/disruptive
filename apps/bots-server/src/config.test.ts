import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "./config.ts";
import { isTransient } from "./log.ts";

const URL = "postgres://app:senha-sintetica@db:5432/disruptive";

describe("configuração", () => {
  test("lê DATABASE_URL e usa porta 3000 por padrão", () => {
    expect(loadConfig({ DATABASE_URL: URL })).toEqual({ databaseUrl: URL, port: 3000, hostname: "0.0.0.0" });
    expect(loadConfig({ DATABASE_URL: URL, PORT: "8080", HOST: "127.0.0.1" }).port).toBe(8080);
  });

  test("lê a URL de um arquivo de segredo", () => {
    const config = loadConfig({ DATABASE_URL_FILE: "/run/secrets/database_url" }, (path) => {
      expect(path).toBe("/run/secrets/database_url");
      return `${URL}\n`;
    });
    expect(config.databaseUrl).toBe(URL);
  });

  test("recusa entrada ausente, dupla ou inválida sem repetir o valor", () => {
    const cases: Record<string, string | undefined>[] = [
      {},
      { DATABASE_URL: URL, DATABASE_URL_FILE: "/x" },
      { DATABASE_URL: "mysql://segredo@host/db" },
      { DATABASE_URL: "segredo" },
      { DATABASE_URL: "postgres://app:segredo@db:porta/disruptive" },
      { DATABASE_URL: "postgres://app:segredo@[::1/disruptive" },
      { DATABASE_URL: "postgres://app:segredo@/disruptive" },
      { DATABASE_URL: "postgres:///disruptive?password=segredo" },
      { DATABASE_URL: URL, PORT: "70000" },
    ];
    for (const env of cases) {
      try {
        loadConfig(env);
        throw new Error("deveria falhar");
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        expect((err as Error).message).not.toContain("segredo");
        expect((err as Error).message).not.toContain("senha");
      }
    }
    expect(() =>
      loadConfig({ DATABASE_URL_FILE: "/nao/existe" }, () => {
        throw new Error("ENOENT /nao/existe");
      }),
    ).toThrow("não foi possível ler DATABASE_URL_FILE");
  });

  test("BOTS_WEB_ORIGIN aceita só uma origem HTTPS exata", () => {
    expect(loadConfig({ DATABASE_URL: URL, BOTS_WEB_ORIGIN: "https://bots.exemplo.test/" }).webOrigin).toBe(
      "https://bots.exemplo.test",
    );
    expect(loadConfig({ DATABASE_URL: URL }).webOrigin).toBeUndefined();
    for (const bad of ["http://bots.exemplo.test", "https://bots.exemplo.test/web", "*"]) {
      expect(() => loadConfig({ DATABASE_URL: URL, BOTS_WEB_ORIGIN: bad })).toThrow(ConfigError);
    }
  });

  test("FIRECRAWL_URL opcional: serviço interno http(s)://host:porta, sem credenciais", () => {
    expect(loadConfig({ DATABASE_URL: URL }).firecrawlUrl).toBeUndefined();
    expect(loadConfig({ DATABASE_URL: URL, FIRECRAWL_URL: "http://firecrawl-api:3002" }).firecrawlUrl).toBe(
      "http://firecrawl-api:3002",
    );
    for (const bad of ["firecrawl-api:3002", "http://u:segredo@firecrawl-api:3002", "http://firecrawl-api:3002/v2"]) {
      expect(() => loadConfig({ DATABASE_URL: URL, FIRECRAWL_URL: bad })).toThrow(ConfigError);
      try {
        loadConfig({ DATABASE_URL: URL, FIRECRAWL_URL: bad });
      } catch (error) {
        expect((error as Error).message).not.toContain("segredo");
      }
    }
  });

  test("BOTS_PUBLIC_ORIGIN (documento CIMD dos conectores) aceita só uma origem HTTPS exata", () => {
    expect(loadConfig({ DATABASE_URL: URL, BOTS_PUBLIC_ORIGIN: "https://bots.exemplo.test:8443" }).publicOrigin).toBe(
      "https://bots.exemplo.test:8443",
    );
    expect(loadConfig({ DATABASE_URL: URL }).publicOrigin).toBeUndefined();
    for (const bad of ["http://bots.exemplo.test", "https://bots.exemplo.test/webhooks", "*"]) {
      expect(() => loadConfig({ DATABASE_URL: URL, BOTS_PUBLIC_ORIGIN: bad })).toThrow(ConfigError);
    }
  });

  test("só repete a migração em erro de conexão", () => {
    expect(isTransient(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isTransient(Object.assign(new Error("x"), { code: "57P03" }))).toBe(true);
    expect(isTransient(Object.assign(new Error("x"), { code: "08006" }))).toBe(true);
    expect(isTransient(Object.assign(new Error("x"), { code: "42P01" }))).toBe(false);
    expect(isTransient(new Error("x"))).toBe(false);
  });
});
