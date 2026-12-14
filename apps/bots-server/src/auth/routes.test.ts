import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { createApp } from "../app.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { testHasher } from "../testing/hasher.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { bootstrapOwner } from "./bootstrap.ts";
import { AttemptLimiter } from "./limiter.ts";
import { type AuthDeps, type AuthEnv, requireOwnerSession } from "./routes.ts";
import { authenticateSession, hashToken, OWNER_SESSION_COOKIE } from "./session.ts";

const ORIGIN = "https://bots.exemplo.test";
const EMAIL = "dono@exemplo.test";
const PASSWORD = "senha-sintetica-1";

describe("sessão web do dono", () => {
  let client: SqlClient;
  let memberId: string;
  let now: number;
  let limiter: AttemptLimiter;
  let logs: string[];
  let spies: Array<{ mockRestore(): void }>;

  beforeAll(async () => {
    ({ client } = await createPgliteClient());
    await migrate(client);
    const result = await bootstrapOwner(client, { email: EMAIL, password: PASSWORD }, testHasher);
    if (result.status !== "created") throw new Error("bootstrap");
    memberId = result.memberId;
  }, 60_000);
  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    now = 1_000_000;
    limiter = new AttemptLimiter(() => now);
    logs = [];
    const capture = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    spies = [spyOn(console, "log").mockImplementation(capture), spyOn(console, "error").mockImplementation(capture)];
    await client.query("DELETE FROM web_session");
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  function makeApp(overrides: Partial<AuthDeps> = {}) {
    const auth: AuthDeps = { client, hasher: testHasher, webOrigin: ORIGIN, limiter, ...overrides };
    const app = createApp({ isReady: async () => true, auth });
    // Rota protegida de exemplo, como as de pareamento (#159) vão usar.
    const guarded = new Hono<AuthEnv>();
    guarded.use(requireOwnerSession(auth));
    guarded.get("/whoami", (c) => c.json({ memberId: c.var.ownerSession.memberId }));
    guarded.post("/acao", (c) => c.body(null, 204));
    app.route("/api/v1/teste", guarded);
    return app;
  }

  type Init = {
    origin?: string | null;
    cookie?: string;
    body?: unknown;
    contentType?: string;
    ip?: string;
    site?: string;
  };
  function call(app: ReturnType<typeof makeApp>, method: string, path: string, init: Init = {}) {
    const headers = new Headers();
    if (init.origin !== null) headers.set("origin", init.origin ?? ORIGIN);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (init.site) headers.set("sec-fetch-site", init.site);
    let body: string | undefined;
    if (init.body !== undefined) {
      body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
      headers.set("content-type", init.contentType ?? "application/json");
    }
    return app.fetch(new Request(`http://interno${path}`, { method, headers, body }), {
      remoteAddress: init.ip ?? "192.0.2.1",
    });
  }
  const login = (
    app: ReturnType<typeof makeApp>,
    body: unknown = { email: EMAIL, password: PASSWORD },
    init: Init = {},
  ) => call(app, "POST", "/api/v1/session", { body, ...init });

  function tokenOf(res: Response): string {
    const cookie = res.headers.get("set-cookie") ?? "";
    const match = new RegExp(`^${OWNER_SESSION_COOKIE}=([^;]+);`).exec(cookie);
    if (!match?.[1]) throw new Error("sem cookie");
    return match[1];
  }

  test("login certo abre sessão opaca com cookie seguro", async () => {
    const app = makeApp();
    const res = await login(app, { email: "  DONO@Exemplo.test ", password: PASSWORD });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ memberId });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("Domain");
    const token = tokenOf(res);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Só o resumo do token vai para o banco.
    const rows = await client.query<{ token_hash: Uint8Array }>("SELECT token_hash FROM web_session");
    expect(rows).toHaveLength(1);
    expect(Buffer.from(rows[0]?.token_hash ?? []).equals(Buffer.from(hashToken(token)))).toBe(true);

    const who = await call(app, "GET", "/api/v1/teste/whoami", { cookie: `${OWNER_SESSION_COOKIE}=${token}` });
    expect(who.status).toBe(200);
    expect(await who.json()).toEqual({ memberId });
  });

  test("conta inexistente e senha errada dão a mesma resposta", async () => {
    const app = makeApp();
    const wrong = await login(app, { email: EMAIL, password: "senha-errada-123" });
    const missing = await login(app, { email: "ninguem@exemplo.test", password: "senha-errada-123" });
    expect(wrong.status).toBe(401);
    expect(missing.status).toBe(401);
    const a = (await wrong.json()) as { error: Record<string, unknown> };
    const b = (await missing.json()) as { error: Record<string, unknown> };
    expect(Object.keys(a.error).sort()).toEqual(["code", "requestId"]);
    expect(a.error.code).toBe("unauthenticated");
    expect({ ...a.error, requestId: "" }).toEqual({ ...b.error, requestId: "" });
    expect(wrong.headers.get("set-cookie")).toBeNull();
    expect(missing.headers.get("set-cookie")).toBeNull();
  });

  test("entrada inválida falha antes de autenticar, sem repetir o valor", async () => {
    const app = makeApp();
    const cases: Init[] = [
      { body: "não é json" },
      { body: [] },
      { body: { email: EMAIL } },
      { body: { email: EMAIL, password: PASSWORD, admin: true } },
      { body: { email: "sem-arroba", password: PASSWORD } },
      { body: { email: EMAIL, password: 12345 } },
      { body: { email: EMAIL, password: "x".repeat(300) } },
      { body: { email: EMAIL, password: PASSWORD }, contentType: "text/plain" },
      { body: { email: EMAIL, password: "y".repeat(5000) } },
    ];
    for (const init of cases) {
      const res = await call(app, "POST", "/api/v1/session", init);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain(EMAIL);
      expect(text).not.toContain(PASSWORD);
    }
    expect(await client.query("SELECT 1 FROM web_session")).toHaveLength(0);
  });

  /** Corpo em streaming, sem Content-Length, entregue um pedaço por vez. Conta quantos pedaços foram lidos. */
  function streamed(chunks: Uint8Array[]) {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[pulled];
        if (next === undefined) controller.close();
        else {
          pulled++;
          controller.enqueue(next);
        }
      },
    });
    const request = new Request("http://interno/api/v1/session", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body,
      duplex: "half",
    });
    return { request, pulled: () => pulled };
  }

  test("corpo em streaming acima do limite é recusado sem ler o resto", async () => {
    const app = makeApp();
    const chunks = Array.from({ length: 64 }, () => new TextEncoder().encode("x".repeat(1024)));
    const { request, pulled } = streamed(chunks);
    expect(request.headers.get("content-length")).toBeNull();
    const res = await app.fetch(request, { remoteAddress: "192.0.2.1" });
    expect(res.status).toBe(400);
    expect(pulled()).toBeLessThan(10);
    expect(await client.query("SELECT 1 FROM web_session")).toHaveLength(0);
  });

  test("JSON válido em pedaços, cortando um caractere multibyte, autentica", async () => {
    const app = makeApp();
    const bytes = new TextEncoder().encode(`{"email":"${EMAIL}","password":"${PASSWORD}"}`);
    const pieces = (data: Uint8Array) =>
      Array.from({ length: Math.ceil(data.byteLength / 7) }, (_, i) => data.slice(i * 7, i * 7 + 7));
    const first = streamed(pieces(bytes));
    expect((await app.fetch(first.request, { remoteAddress: "192.0.2.1" })).status).toBe(201);

    // Um e-mail com acento partido entre dois pedaços chega inteiro (e não existe, então 401, não 400).
    const accented = new TextEncoder().encode(`{"email":"joão@exemplo.test","password":"${PASSWORD}"}`);
    const cut = accented.indexOf(0xc3) + 1;
    const split = streamed([accented.slice(0, cut), accented.slice(cut)]);
    expect((await app.fetch(split.request, { remoteAddress: "192.0.2.1" })).status).toBe(401);

    // UTF-8 inválido é recusado como entrada inválida.
    const broken = streamed([new Uint8Array([0x7b, 0xff, 0x7d])]);
    expect((await app.fetch(broken.request, { remoteAddress: "192.0.2.1" })).status).toBe(400);
  });

  test("Content-Length acima do limite ou malformado é recusado antes de ler", async () => {
    const app = makeApp();
    for (const length of ["5000", "-1", "abc"]) {
      const res = await app.fetch(
        new Request("http://interno/api/v1/session", {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json", "content-length": length },
          body: "{}",
        }),
        { remoteAddress: "192.0.2.1" },
      );
      expect(res.status).toBe(400);
    }
  });

  test("origem inválida é recusada no login, no logout e nas rotas protegidas", async () => {
    const app = makeApp();
    const bad: Init[] = [
      { origin: null },
      { origin: "https://outro.exemplo.test" },
      { origin: "http://bots.exemplo.test" },
      { origin: `${ORIGIN}.evil.test` },
      { origin: "null" },
      { site: "cross-site" },
    ];
    for (const init of bad) {
      expect((await login(app, undefined, init)).status).toBe(403);
      expect((await call(app, "DELETE", "/api/v1/session", init)).status).toBe(403);
    }
    // Host forjado não muda nada: a origem vem só da configuração.
    const forged = await app.fetch(
      new Request("http://interno/api/v1/session", {
        method: "POST",
        headers: {
          origin: "https://atacante.test",
          host: "atacante.test",
          "x-forwarded-host": "atacante.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
      }),
      { remoteAddress: "192.0.2.1" },
    );
    expect(forged.status).toBe(403);

    const token = tokenOf(await login(app));
    const cookie = `${OWNER_SESSION_COOKIE}=${token}`;
    expect(
      (await call(app, "POST", "/api/v1/teste/acao", { cookie, origin: "https://outro.exemplo.test" })).status,
    ).toBe(403);
    expect((await call(app, "POST", "/api/v1/teste/acao", { cookie })).status).toBe(204);
  });

  test("sem origem configurada, toda operação web é recusada", async () => {
    const app = makeApp({ webOrigin: undefined });
    expect((await login(app)).status).toBe(403);
    expect((await call(app, "DELETE", "/api/v1/session")).status).toBe(403);
  });

  test("logout revoga a sessão e apaga o cookie", async () => {
    const app = makeApp();
    const token = tokenOf(await login(app));
    const other = tokenOf(await login(app));
    const cookie = `${OWNER_SESSION_COOKIE}=${token}`;
    const res = await call(app, "DELETE", "/api/v1/session", { cookie });
    expect(res.status).toBe(204);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await authenticateSession(client, token)).toBeUndefined();
    expect((await call(app, "GET", "/api/v1/teste/whoami", { cookie })).status).toBe(401);
    // Outra sessão continua valendo; repetir o logout é inofensivo.
    expect(await authenticateSession(client, other)).toBeDefined();
    expect((await call(app, "DELETE", "/api/v1/session", { cookie })).status).toBe(204);
    expect((await call(app, "DELETE", "/api/v1/session")).status).toBe(204);
  });

  test("sessão vencida, adulterada ou ausente não autentica", async () => {
    const app = makeApp({ sessionTtlMs: 1000 });
    const token = tokenOf(await login(app));
    await client.query(
      "UPDATE web_session SET expires_at = now() - interval '1 second', created_at = now() - interval '2 seconds'",
    );
    expect(await authenticateSession(client, token)).toBeUndefined();
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    for (const cookie of [`${OWNER_SESSION_COOKIE}=${token}`, `${OWNER_SESSION_COOKIE}=${tampered}`, "", "outro=1"]) {
      expect((await call(app, "GET", "/api/v1/teste/whoami", { cookie })).status).toBe(401);
    }
  });

  test("limita tentativas por conta, inclusive de conta inexistente, com erro uniforme", async () => {
    const app = makeApp();
    for (const email of [EMAIL, "ninguem@exemplo.test"]) {
      for (let i = 0; i < 5; i++) {
        expect((await login(app, { email, password: "senha-errada-123" }, { ip: `198.51.100.${i + 1}` })).status).toBe(
          401,
        );
      }
      const limited = await login(app, { email, password: PASSWORD }, { ip: "203.0.113.1" });
      expect(limited.status).toBe(429);
      const body = (await limited.json()) as { error: { code: string; retryAfterMs: number } };
      expect(body.error.code).toBe("rate_limited");
      expect(body.error.retryAfterMs).toBeGreaterThan(0);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    // Depois da janela, a senha certa volta a entrar e zera as falhas da conta.
    now += 15 * 60 * 1000;
    expect((await login(app)).status).toBe(201);
  });

  test("limita tentativas por endereço de origem, em várias contas", async () => {
    const app = makeApp();
    for (let i = 0; i < 20; i++) {
      expect((await login(app, { email: `conta${i}@exemplo.test`, password: "senha-errada-123" })).status).toBe(401);
    }
    expect((await login(app)).status).toBe(429);
    expect((await login(app, undefined, { ip: "203.0.113.9" })).status).toBe(201);
  });

  test("tentativas simultâneas não passam do limite", async () => {
    const app = makeApp();
    const results = await Promise.all(
      Array.from({ length: 12 }, () => login(app, { email: EMAIL, password: "senha-errada-123" })),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(7);
  });

  test("não existe cadastro pela web", async () => {
    const app = makeApp();
    for (const path of ["/api/v1/owner", "/api/v1/signup", "/api/v1/register", "/api/v1/members"]) {
      expect((await call(app, "POST", path, { body: { email: "novo@exemplo.test", password: PASSWORD } })).status).toBe(
        404,
      );
    }
    expect(await client.query("SELECT 1 FROM member")).toHaveLength(1);
  });

  test("logs não levam e-mail, senha, token nem endereço", async () => {
    const app = makeApp();
    const token = tokenOf(await login(app, undefined, { ip: "192.0.2.77" }));
    await login(app, { email: EMAIL, password: "senha-errada-123" }, { ip: "192.0.2.77" });
    await login(app, undefined, { origin: "https://outro.exemplo.test" });
    await call(app, "DELETE", "/api/v1/session", { cookie: `${OWNER_SESSION_COOKIE}=${token}` });
    expect(logs.length).toBeGreaterThan(0);
    const all = logs.join("\n");
    for (const secret of [EMAIL, PASSWORD, "senha-errada-123", token, "192.0.2.77"]) expect(all).not.toContain(secret);
  });
});
