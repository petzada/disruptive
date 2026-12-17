import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { AttemptLimiter } from "../auth/limiter.ts";
import { authenticateSession, readSessionCookie } from "../auth/session.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import {
  call,
  captureLogs,
  claim,
  EMAIL,
  EVIL_ORIGIN,
  issuePairing,
  login,
  makeDeviceApp,
  ORIGIN,
  PASSWORD,
  pairDevice,
  resetDevices,
  SOURCE_IP,
  setupDatabase,
  type TestApp,
} from "../testing/devices.ts";
import { createPairing, PairingCodeHasher } from "./pairing.ts";
import { consumeEventTicket } from "./store.ts";

const sha256 = (value: string) => new Uint8Array(createHash("sha256").update(value).digest());
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("pareamento e dispositivos", () => {
  let client: SqlClient;
  let app: TestApp;
  let hub: ReturnType<typeof makeDeviceApp>["hub"];
  let devices: ReturnType<typeof makeDeviceApp>["devices"];
  let cookie: string;
  let logs: ReturnType<typeof captureLogs>;
  let secrets: string[];

  beforeAll(async () => {
    ({ client } = await setupDatabase());
  }, 60_000);
  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await resetDevices(client);
    logs = captureLogs();
    ({ app, hub, devices } = makeDeviceApp(client));
    cookie = await login(app);
    secrets = [cookie.split("=")[1] ?? "", PASSWORD, EMAIL, SOURCE_IP];
  });
  afterEach(() => {
    logs.restore();
    // Nenhum valor sensível chega aos logs: código, token, ticket, cookie, senha, e-mail, endereço ou nome.
    const all = logs.lines.join("\n");
    for (const secret of secrets) if (secret.length > 0) expect(all).not.toContain(secret);
    expect(all).not.toContain("Notebook");
  });

  async function pair(label = "Notebook de teste", kind: "desktop" | "pwa" = "desktop") {
    const device = await pairDevice(app, cookie, label, kind);
    secrets.push(device.token);
    return device;
  }

  describe("emissão do desafio", () => {
    test("só a sessão do dono, da origem configurada, emite código de oito dígitos por cinco minutos", async () => {
      expect((await call(app, "POST", "/api/v1/pairings", { origin: ORIGIN })).status).toBe(401);
      expect((await call(app, "POST", "/api/v1/pairings", { origin: EVIL_ORIGIN, cookie })).status).toBe(403);
      expect((await call(app, "POST", "/api/v1/pairings", { origin: null, cookie })).status).toBe(403);
      // Um dispositivo não emite pareamento: a rota só aceita a sessão web.
      const device = await pair();
      expect((await call(app, "POST", "/api/v1/pairings", { origin: ORIGIN, bearer: device.token })).status).toBe(401);

      const before = Date.now();
      const res = await call(app, "POST", "/api/v1/pairings", { origin: ORIGIN, cookie });
      expect(res.status).toBe(201);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = (await res.json()) as { code: string; expiresAt: string };
      secrets.push(body.code);
      expect(Object.keys(body).sort()).toEqual(["code", "expiresAt"]);
      expect(body.code).toMatch(/^[0-9]{8}$/);
      const ttl = Date.parse(body.expiresAt) - before;
      expect(ttl).toBeGreaterThan(4 * 60 * 1000);
      expect(ttl).toBeLessThanOrEqual(5 * 60 * 1000 + 5000);
    });

    test("o banco guarda só o HMAC do código, nunca o código nem o SHA-256 simples", async () => {
      const { code } = await issuePairing(app, cookie);
      secrets.push(code);
      const rows = await client.query<{ code_hash: Uint8Array; dump: string }>(
        "SELECT code_hash, row_to_json(p)::text AS dump FROM pairing_challenge p WHERE consumed_at IS NULL",
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.dump).not.toContain(code);
      expect(hex(new Uint8Array(rows[0]?.code_hash ?? []))).not.toBe(hex(sha256(code)));
      expect(rows[0]?.dump).not.toContain(hex(sha256(code)));
    });

    test("novo desafio da mesma sessão substitui o anterior", async () => {
      const first = await issuePairing(app, cookie);
      const second = await issuePairing(app, cookie);
      secrets.push(first.code, second.code);
      if (first.code !== second.code) expect((await claim(app, first.code)).status).toBe(401);
      expect((await claim(app, second.code)).status).toBe(201);
    });

    test("emissões simultâneas da mesma sessão deixam um só desafio ativo", async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => call(app, "POST", "/api/v1/pairings", { origin: ORIGIN, cookie })),
      );
      expect(results.map((r) => r.status)).toEqual(Array(6).fill(201));
      const codes = await Promise.all(results.map(async (r) => ((await r.json()) as { code: string }).code));
      secrets.push(...codes);
      const [active] = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pairing_challenge WHERE consumed_at IS NULL",
      );
      expect(active?.n).toBe(1);
      // O ativo é o de um dos códigos emitidos, e só ele pareia; os outros já não valem. (Pareia primeiro: cinco
      // códigos errados antes esgotariam o desafio.)
      const hasher = devices.codeHasher;
      if (hasher === undefined) throw new Error("hasher");
      const [row] = await client.query<{ code_hash: Uint8Array }>(
        "SELECT code_hash FROM pairing_challenge WHERE consumed_at IS NULL",
      );
      const activeHex = hex(new Uint8Array(row?.code_hash ?? []));
      const winners = codes.filter((code) => hex(hasher.digest(code)) === activeHex);
      expect(winners).toHaveLength(1);
      const ok = await claim(app, winners[0] ?? "");
      expect(ok.status).toBe(201);
      secrets.push(((await ok.json()) as { token: string }).token);
      for (const code of codes.filter((c) => c !== winners[0])) expect((await claim(app, code)).status).toBe(401);
    });

    test("a emissão trava a sessão antes de encerrar os desafios anteriores", async () => {
      // O PGlite é uma sessão só e não intercala transações; a ordem das instruções é o que garante a
      // serialização no Postgres real (a segunda emissão espera o commit da primeira e encerra o desafio dela).
      const session = await authenticateSession(client, readSessionCookie(cookie));
      if (session === undefined) throw new Error("sessão");
      const statements: string[] = [];
      const recording = {
        ...client,
        transaction: <T>(fn: (tx: SqlExecutor) => Promise<T>) =>
          client.transaction((tx) =>
            fn({
              query: (text, params) => {
                statements.push(text.replace(/\s+/g, " ").trim());
                return tx.query(text, params);
              },
              exec: (text) => tx.exec(text),
            }),
          ),
      } as SqlClient;
      const created = await createPairing(recording, session, new PairingCodeHasher());
      secrets.push(created?.code ?? "");
      expect(statements[0]).toMatch(/^SELECT id FROM web_session WHERE id = \$1 .* FOR UPDATE$/);
      expect(statements[1]).toMatch(/^UPDATE pairing_challenge SET consumed_at = now\(\)/);

      // Sessão encerrada antes de travar: nada é emitido.
      await call(app, "DELETE", "/api/v1/session", { origin: ORIGIN, cookie });
      expect(await createPairing(client, session, new PairingCodeHasher())).toBeUndefined();
      const [active] = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pairing_challenge WHERE consumed_at IS NULL AND session_id = $1",
        [session.sessionId],
      );
      expect(active?.n).toBe(1);
    });

    test("emissão limitada por sessão", async () => {
      const limited = makeDeviceApp(client, {
        limiter: new AttemptLimiter(),
        limits: {
          pairingSession: { max: 2, windowMs: 60_000 },
          claimSource: { max: 20, windowMs: 60_000 },
          ticketDevice: { max: 30, windowMs: 60_000 },
        },
      });
      const own = await login(limited.app);
      secrets.push(own.split("=")[1] ?? "");
      for (let i = 0; i < 2; i++) await issuePairing(limited.app, own);
      const res = await call(limited.app, "POST", "/api/v1/pairings", { origin: ORIGIN, cookie: own });
      expect(res.status).toBe(429);
      expect(((await res.json()) as { error: { retryAfterMs: number } }).error.retryAfterMs).toBeGreaterThan(0);
    });
  });

  describe("troca do código por um dispositivo", () => {
    test("pareia uma vez, devolve o token uma vez e guarda só o resumo dele", async () => {
      const { code } = await issuePairing(app, cookie);
      secrets.push(code);
      const res = await claim(app, code, { label: "  Notebook de teste  ", kind: "pwa", origin: ORIGIN });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { deviceId: string; token: string };
      secrets.push(body.token);
      expect(Object.keys(body).sort()).toEqual(["deviceId", "token"]);
      expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const [row] = await client.query<{ token_hash: Uint8Array; label: string; kind: string; dump: string }>(
        "SELECT token_hash, label, kind, row_to_json(d)::text AS dump FROM device d WHERE id = $1",
        [body.deviceId],
      );
      expect(row?.label).toBe("Notebook de teste");
      expect(row?.kind).toBe("pwa");
      expect(hex(new Uint8Array(row?.token_hash ?? []))).toBe(hex(sha256(body.token)));
      expect(row?.dump).not.toContain(body.token);
      // Reuso do mesmo código: recusado, igual a um código errado.
      const again = await claim(app, code);
      expect(again.status).toBe(401);
      expect(((await again.json()) as { error: { code: string } }).error.code).toBe("unauthenticated");
    });

    test("corrida: pedidos simultâneos com o mesmo código criam um único dispositivo", async () => {
      const { code } = await issuePairing(app, cookie);
      secrets.push(code);
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => claim(app, code, { label: `D${i}` })));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 401)).toHaveLength(7);
      for (const r of results) if (r.status === 201) secrets.push(((await r.json()) as { token: string }).token);
      const [count] = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM device");
      expect(count?.n).toBe(1);
    });

    test("código vencido não pareia", async () => {
      const { code } = await issuePairing(app, cookie);
      secrets.push(code);
      await client.query(
        "UPDATE pairing_challenge SET created_at = now() - interval '10 minutes', expires_at = now() - interval '1 second'",
      );
      expect((await claim(app, code)).status).toBe(401);
      const [row] = await client.query<{ consumed: boolean }>(
        "SELECT consumed_at IS NOT NULL AS consumed FROM pairing_challenge",
      );
      expect(row?.consumed).toBe(true);
    });

    test("cinco erros esgotam o desafio; quatro ainda deixam parear", async () => {
      const { code } = await issuePairing(app, cookie);
      secrets.push(code);
      const wrong = code === "00000000" ? "00000001" : "00000000";
      for (let i = 0; i < 4; i++) expect((await claim(app, wrong)).status).toBe(401);
      const device = await claim(app, code);
      expect(device.status).toBe(201);
      secrets.push(((await device.json()) as { token: string }).token);

      const next = await issuePairing(app, cookie);
      secrets.push(next.code);
      const wrongNext = next.code === "00000000" ? "00000001" : "00000000";
      for (let i = 0; i < 5; i++) expect((await claim(app, wrongNext)).status).toBe(401);
      expect((await claim(app, next.code)).status).toBe(401);
    });

    test("logout do dono invalida o desafio pendente", async () => {
      const { code } = await issuePairing(app, cookie);
      secrets.push(code);
      expect((await call(app, "DELETE", "/api/v1/session", { origin: ORIGIN, cookie })).status).toBe(204);
      expect((await claim(app, code)).status).toBe(401);
    });

    test("tentativas limitadas por endereço de origem, com Retry-After", async () => {
      const limited = makeDeviceApp(client, {
        limiter: new AttemptLimiter(),
        limits: {
          pairingSession: { max: 10, windowMs: 60_000 },
          claimSource: { max: 3, windowMs: 60_000 },
          ticketDevice: { max: 30, windowMs: 60_000 },
        },
      });
      for (let i = 0; i < 3; i++) expect((await claim(limited.app, "12345678")).status).toBe(401);
      const blocked = await claim(limited.app, "12345678");
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
      // Outro endereço segue com a própria cota.
      expect((await claim(limited.app, "12345678", { ip: "198.51.100.7" })).status).toBe(401);
    });

    test("entrada fora do contrato falha antes de qualquer efeito", async () => {
      const { code } = await issuePairing(app, cookie);
      secrets.push(code);
      const bad: unknown[] = [
        { code: Number(code), label: "x", kind: "desktop" },
        { code: code.slice(1), label: "x", kind: "desktop" },
        { code: `${code} `, label: "x", kind: "desktop" },
        { code, label: "   ", kind: "desktop" },
        { code, label: "a".repeat(61), kind: "desktop" },
        { code, label: "linha\nquebrada", kind: "desktop" },
        { code, label: "x", kind: "phone" },
        { code, label: "x", kind: "desktop", extra: true },
        { code, label: "x" },
        "não é json",
      ];
      for (const body of bad) {
        const res = await call(app, "POST", "/api/v1/devices", { body });
        expect(res.status).toBe(400);
      }
      const [row] = await client.query<{ failed_attempts: number }>("SELECT failed_attempts FROM pairing_challenge");
      expect(row?.failed_attempts).toBe(0);
      expect((await claim(app, code)).status).toBe(201);
    });

    test("navegador de outra origem é recusado; transporte nativo sem Origin passa", async () => {
      const { code } = await issuePairing(app, cookie);
      secrets.push(code);
      expect((await claim(app, code, { origin: EVIL_ORIGIN })).status).toBe(403);
      const res = await claim(app, code, { origin: null });
      expect(res.status).toBe(201);
      secrets.push(((await res.json()) as { token: string }).token);
    });

    test("Origin: null (Safari, #349) só vale na troca do código, que exige o código de uso único", async () => {
      const { code } = await issuePairing(app, cookie);
      secrets.push(code);
      // Sem o código certo, `null` não abre nada.
      expect((await claim(app, code === "00000000" ? "11111111" : "00000000", { origin: "null" })).status).toBe(401);
      const res = await claim(app, code, { origin: "null", kind: "pwa" });
      expect(res.status).toBe(201);
      const device = (await res.json()) as { deviceId: string; token: string };
      secrets.push(device.token);
      // O código é de uso único: repetir com `null` não pareia de novo.
      expect((await claim(app, code, { origin: "null" })).status).toBe(401);

      // Nas outras rotas, `null` é recusado: com cookie de sessão ou com token de dispositivo.
      expect((await call(app, "POST", "/api/v1/session", { origin: "null", body: {} })).status).toBe(403);
      expect((await call(app, "POST", "/api/v1/pairings", { origin: "null", cookie })).status).toBe(403);
      expect((await call(app, "DELETE", `/api/v1/devices/${device.deviceId}`, { origin: "null", cookie })).status).toBe(
        403,
      );
      expect((await call(app, "GET", "/api/v1/devices", { origin: "null", bearer: device.token })).status).toBe(403);
      expect((await call(app, "POST", "/api/v1/events/tickets", { origin: "null", bearer: device.token })).status).toBe(
        403,
      );
      // A origem certa continua aceita.
      expect((await call(app, "GET", "/api/v1/devices", { origin: ORIGIN, bearer: device.token })).status).toBe(200);
    });

    test("reinício do processo (nova chave do HMAC) invalida desafios pendentes", async () => {
      const { code } = await issuePairing(app, cookie);
      secrets.push(code);
      const restarted = makeDeviceApp(client, { codeHasher: new PairingCodeHasher() });
      expect((await claim(restarted.app, code)).status).toBe(401);
    });
  });

  describe("autenticação, lista e revogação", () => {
    test("lista dispositivos distintos para o dono e para um dispositivo, com paginação estável", async () => {
      const a = await pair("Notebook A", "desktop");
      const b = await pair("Notebook B", "pwa");
      const c = await pair("Notebook C", "desktop");

      expect((await call(app, "GET", "/api/v1/devices")).status).toBe(401);
      expect((await call(app, "GET", "/api/v1/devices", { authorization: "Bearer curto" })).status).toBe(401);
      expect((await call(app, "GET", "/api/v1/devices", { authorization: `Basic ${a.token}` })).status).toBe(401);

      const byOwner = await call(app, "GET", "/api/v1/devices", { cookie });
      expect(byOwner.status).toBe(200);
      const ownerList = (await byOwner.json()) as { items: Array<Record<string, unknown>>; nextCursor: null };
      expect(ownerList.items.map((d) => d.id)).toEqual([a.deviceId, b.deviceId, c.deviceId]);
      expect(ownerList.nextCursor).toBeNull();
      expect(ownerList.items[1]).toEqual({ id: b.deviceId, label: "Notebook B", kind: "pwa" });

      // O próprio pedido do dispositivo marca lastSeenAt.
      const byDevice = await call(app, "GET", "/api/v1/devices?limit=2", { bearer: a.token });
      expect(byDevice.status).toBe(200);
      const page1 = (await byDevice.json()) as {
        items: Array<{ id: string; lastSeenAt?: string }>;
        nextCursor: string;
      };
      expect(page1.items.map((d) => d.id)).toEqual([a.deviceId, b.deviceId]);
      expect(typeof page1.items[0]?.lastSeenAt).toBe("string");
      expect(page1.nextCursor).toEqual(expect.any(String));
      expect(page1.nextCursor).not.toContain(a.deviceId);
      const page2 = (await (
        await call(app, "GET", `/api/v1/devices?limit=2&after=${page1.nextCursor}`, { bearer: a.token })
      ).json()) as { items: Array<{ id: string }>; nextCursor: null };
      expect(page2.items.map((d) => d.id)).toEqual([c.deviceId]);
      expect(page2.nextCursor).toBeNull();

      for (const query of ["limit=0", "limit=101", "limit=x", "after=lixo", `after=${btoa("d1:nao-uuid")}`]) {
        expect((await call(app, "GET", `/api/v1/devices?${query}`, { cookie })).status).toBe(400);
      }
    });

    test("revogar um dispositivo invalida só ele, na hora, e grava device.revoked", async () => {
      const a = await pair("Notebook A");
      const b = await pair("Notebook B");
      expect((await call(app, "GET", "/api/v1/devices", { bearer: a.token })).status).toBe(200);

      // O dono revoga A pela web; precisa da origem configurada.
      expect((await call(app, "DELETE", `/api/v1/devices/${a.deviceId}`, { cookie, origin: EVIL_ORIGIN })).status).toBe(
        403,
      );
      expect((await call(app, "DELETE", `/api/v1/devices/${a.deviceId}`, { cookie, origin: ORIGIN })).status).toBe(204);
      expect((await call(app, "GET", "/api/v1/devices", { bearer: a.token })).status).toBe(401);
      expect((await call(app, "POST", "/api/v1/events/tickets", { bearer: a.token })).status).toBe(401);
      const list = (await (await call(app, "GET", "/api/v1/devices", { bearer: b.token })).json()) as {
        items: Array<{ id: string }>;
      };
      expect(list.items.map((d) => d.id)).toEqual([b.deviceId]);

      // Repetir é idempotente; o evento sai uma vez só.
      expect((await call(app, "DELETE", `/api/v1/devices/${a.deviceId}`, { cookie, origin: ORIGIN })).status).toBe(204);
      const events = await client.query<{ seq: string; type: string; data: { deviceId: string } }>(
        "SELECT seq, type, data FROM workspace_event ORDER BY seq",
      );
      expect(events.map((e) => [Number(e.seq), e.type, e.data.deviceId])).toEqual([[1, "device.revoked", a.deviceId]]);

      // Um dispositivo revoga a si mesmo (ou outro) pelo token, sem cookie.
      expect((await call(app, "DELETE", `/api/v1/devices/${b.deviceId}`, { bearer: b.token })).status).toBe(204);
      expect((await call(app, "GET", "/api/v1/devices", { bearer: b.token })).status).toBe(401);
      expect((await call(app, "GET", "/api/v1/devices", { cookie })).status).toBe(200);
    });

    test("revogação: id inválido, desconhecido ou de outro workspace", async () => {
      const a = await pair();
      expect((await call(app, "DELETE", "/api/v1/devices/abc", { bearer: a.token })).status).toBe(400);
      expect((await call(app, "DELETE", `/api/v1/devices/${crypto.randomUUID()}`, { bearer: a.token })).status).toBe(
        404,
      );
      // Dispositivo de outro workspace (inserido direto no banco): invisível e irrevogável daqui.
      const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('Outro') RETURNING id");
      const [member] = await client.query<{ id: string }>(
        "INSERT INTO member (workspace_id, email, role) VALUES ($1, 'outro@exemplo.test', 'owner') RETURNING id",
        [ws?.id],
      );
      const [foreign] = await client.query<{ id: string }>(
        `INSERT INTO device (workspace_id, member_id, label, kind, token_hash)
         VALUES ($1, $2, 'Alheio', 'pwa', $3) RETURNING id`,
        [ws?.id, member?.id, sha256(crypto.randomUUID())],
      );
      expect((await call(app, "DELETE", `/api/v1/devices/${foreign?.id}`, { bearer: a.token })).status).toBe(404);
      const list = (await (await call(app, "GET", "/api/v1/devices", { cookie })).json()) as {
        items: Array<{ id: string }>;
      };
      expect(list.items.map((d) => d.id)).toEqual([a.deviceId]);
      await client.query("DELETE FROM device WHERE workspace_id = $1", [ws?.id]);
      await client.query("DELETE FROM member WHERE workspace_id = $1", [ws?.id]);
      await client.query("DELETE FROM workspace WHERE id = $1", [ws?.id]);
    });

    test("dispositivo de navegador precisa da origem configurada; o nativo vai sem Origin", async () => {
      const a = await pair();
      expect((await call(app, "GET", "/api/v1/devices", { bearer: a.token, origin: EVIL_ORIGIN })).status).toBe(403);
      expect((await call(app, "GET", "/api/v1/devices", { bearer: a.token, origin: ORIGIN })).status).toBe(200);
      expect((await call(app, "GET", "/api/v1/devices", { bearer: a.token })).status).toBe(200);
    });
  });

  describe("tickets de eventos", () => {
    test("só dispositivo emite; uso único, 30 s, guardado só como resumo", async () => {
      const a = await pair();
      expect((await call(app, "POST", "/api/v1/events/tickets", { cookie, origin: ORIGIN })).status).toBe(401);
      const before = Date.now();
      const res = await call(app, "POST", "/api/v1/events/tickets", { bearer: a.token });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { ticket: string; expiresAt: string };
      secrets.push(body.ticket);
      expect(Object.keys(body).sort()).toEqual(["expiresAt", "ticket"]);
      const ttl = Date.parse(body.expiresAt) - before;
      expect(ttl).toBeGreaterThan(25_000);
      expect(ttl).toBeLessThanOrEqual(35_000);
      const [row] = await client.query<{ dump: string }>("SELECT row_to_json(t)::text AS dump FROM event_ticket t");
      expect(row?.dump).not.toContain(body.ticket);

      expect(await consumeEventTicket(client, body.ticket)).toEqual(expect.objectContaining({ deviceId: a.deviceId }));
      expect(await consumeEventTicket(client, body.ticket)).toBeUndefined();
    });

    test("ticket vencido não vale", async () => {
      const a = await pair();
      const { ticket } = (await (await call(app, "POST", "/api/v1/events/tickets", { bearer: a.token })).json()) as {
        ticket: string;
      };
      secrets.push(ticket);
      await client.query(
        "UPDATE event_ticket SET created_at = now() - interval '1 minute', expires_at = now() - interval '1 second'",
      );
      expect(await consumeEventTicket(client, ticket)).toBeUndefined();
    });

    test("revogar invalida tickets já emitidos e ainda não usados", async () => {
      const a = await pair();
      const { ticket } = (await (await call(app, "POST", "/api/v1/events/tickets", { bearer: a.token })).json()) as {
        ticket: string;
      };
      secrets.push(ticket);
      expect((await call(app, "DELETE", `/api/v1/devices/${a.deviceId}`, { cookie, origin: ORIGIN })).status).toBe(204);
      expect(await consumeEventTicket(client, ticket)).toBeUndefined();
      expect(hub.count(a.deviceId)).toBe(0);
    });

    test("no máximo cinco tickets pendentes por dispositivo", async () => {
      const a = await pair();
      for (let i = 0; i < 5; i++) {
        const res = await call(app, "POST", "/api/v1/events/tickets", { bearer: a.token });
        expect(res.status).toBe(201);
        secrets.push(((await res.json()) as { ticket: string }).ticket);
      }
      expect((await call(app, "POST", "/api/v1/events/tickets", { bearer: a.token })).status).toBe(429);
    });
  });
});
