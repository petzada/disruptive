// `GET /api/v1/integrations/firecrawl` e a checagem de saúde (spec M4-04, issue #293). Firecrawl falso, sem rede.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decodeFirecrawlStatus } from "../../../../packages/contracts/src/bots/firecrawl.ts";
import { createApp } from "../app.ts";
import { AttemptLimiter } from "../auth/limiter.ts";
import type { SqlClient } from "../db/client.ts";
import { PairingCodeHasher } from "../devices/pairing.ts";
import { RealtimeHub } from "../events/hub.ts";
import { EVIL_ORIGIN, login, ORIGIN, pairDevice, setupDatabase } from "../testing/devices.ts";
import { testHasher } from "../testing/hasher.ts";
import type { FirecrawlFetch } from "./client.ts";
import { createFirecrawlHealth } from "./health.ts";

const BASE = "http://firecrawl-api:3002";

describe("checagem de saúde", () => {
  test("200 na raiz é ok; erro, outro status ou prazo esgotado é unavailable", async () => {
    let answer: () => Promise<Response> = async () => new Response("ok");
    const urls: string[] = [];
    const fetch: FirecrawlFetch = (url, init) => {
      urls.push(url);
      // Como o fetch de verdade: o prazo (AbortSignal) encerra o pedido pendurado.
      return Promise.race([
        answer(),
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }),
        ),
      ]);
    };
    const health = createFirecrawlHealth({ baseUrl: BASE, fetch, ttlMs: 0, callTimeoutMs: 20 });
    expect((await health.status()).state).toBe("ok");
    expect(urls).toEqual([`${BASE}/`]);
    answer = async () => new Response("erro", { status: 502 });
    expect((await health.status()).state).toBe("unavailable");
    answer = async () => {
      throw new TypeError("ECONNREFUSED");
    };
    expect((await health.status()).state).toBe("unavailable");
    answer = () => new Promise<Response>(() => {});
    expect((await health.status()).state).toBe("unavailable");
  });

  test("guarda o resultado por um tempo e junta checagens simultâneas", async () => {
    let calls = 0;
    let clock = Date.parse("2026-12-16T12:00:00.000Z");
    const fetch: FirecrawlFetch = async () => {
      calls++;
      await Bun.sleep(5);
      return new Response("ok");
    };
    const health = createFirecrawlHealth({ baseUrl: BASE, fetch, ttlMs: 15_000, now: () => new Date(clock) });
    const [a, b] = await Promise.all([health.status(), health.status()]);
    expect(calls).toBe(1);
    expect(a).toEqual({ state: "ok", checkedAt: "2026-12-16T12:00:00.000Z" });
    expect(b).toEqual(a);
    clock += 10_000;
    expect(await health.status()).toEqual(a);
    expect(calls).toBe(1);
    clock += 10_000;
    expect((await health.status()).checkedAt).toBe("2026-12-16T12:00:20.000Z");
    expect(calls).toBe(2);
    health.markUnavailable();
    expect((await health.status()).state).toBe("unavailable");
    expect(calls).toBe(2);
  });

  test("sem FIRECRAWL_URL fica unavailable sem tocar a rede", async () => {
    let calls = 0;
    const health = createFirecrawlHealth({
      baseUrl: undefined,
      fetch: async () => {
        calls++;
        return new Response("ok");
      },
    });
    expect((await health.status()).state).toBe("unavailable");
    expect(calls).toBe(0);
  });
});

describe("GET /api/v1/integrations/firecrawl", () => {
  let client: SqlClient;
  let app: ReturnType<typeof createApp>;
  let token: string;
  let up = true;

  beforeAll(async () => {
    ({ client } = await setupDatabase());
    const limiter = new AttemptLimiter();
    const firecrawl = createFirecrawlHealth({
      baseUrl: BASE,
      ttlMs: 0,
      fetch: async () => (up ? new Response("ok") : new Response("", { status: 503 })),
    });
    app = createApp({
      isReady: async () => true,
      auth: { client, hasher: testHasher, webOrigin: ORIGIN, limiter },
      devices: { client, hub: new RealtimeHub(), webOrigin: ORIGIN, limiter, codeHasher: new PairingCodeHasher() },
      firecrawl,
    });
    ({ token } = await pairDevice(app, await login(app)));
  }, 60_000);
  afterAll(async () => client.close());

  const get = (headers: Record<string, string>) => app.request("/api/v1/integrations/firecrawl", { headers });

  test("401 sem dispositivo ou com token inválido", async () => {
    expect((await get({})).status).toBe(401);
    expect((await get({ authorization: "Bearer token-que-nao-existe" })).status).toBe(401);
    expect((await get({ authorization: "Basic abc" })).status).toBe(401);
  });

  test("403 de navegador de outra origem", async () => {
    expect((await get({ origin: EVIL_ORIGIN, authorization: `Bearer ${token}` })).status).toBe(403);
  });

  test("dispositivo pareado recebe {state, checkedAt}", async () => {
    up = true;
    const res = await get({ authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = decodeFirecrawlStatus(await res.json());
    expect(body.state).toBe("ok");
    expect(Number.isNaN(Date.parse(body.checkedAt))).toBe(false);
    up = false;
    const down = decodeFirecrawlStatus(await (await get({ authorization: `Bearer ${token}` })).json());
    expect(down.state).toBe("unavailable");
  });

  test("sem rota de escrita", async () => {
    const res = await app.request("/api/v1/integrations/firecrawl", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
  });
});
