// Cliente do Firecrawl (spec M4-04 §Testes obrigatórios 2, issue #293): Firecrawl falso e DNS falso, nada de rede.
import { describe, expect, test } from "bun:test";
import type { DnsResolve } from "../net/guarded-fetch.ts";
import {
  createFirecrawlClient,
  type FirecrawlClientOptions,
  FirecrawlError,
  type FirecrawlFetch,
  firecrawlUrlFromEnv,
  truncateUtf8,
} from "./client.ts";

const BASE = "http://firecrawl-api:3002";
// Endereços públicos sintéticos fora das faixas de documentação (o guard recusa documentação).
const PUBLIC_V4 = "93.184.215.14";
const PUBLIC_V6 = "2606:2800:21f:cb07:6820:80da:af6b:8b2c";

/** DNS falso: nomes conhecidos para públicos; os "maus" resolvem para privado, tailnet ou metadata. */
const dns: DnsResolve = async (host) => {
  switch (host) {
    case "site.exemplo.com":
    case "outro.exemplo.com":
      return [{ address: PUBLIC_V4, family: 4 }];
    case "v6.exemplo.com":
      return [{ address: PUBLIC_V6, family: 6 }];
    case "privado.exemplo.com":
      return [{ address: "10.0.0.5", family: 4 }];
    case "misto.exemplo.com":
      return [
        { address: PUBLIC_V4, family: 4 },
        { address: "192.168.1.10", family: 4 },
      ];
    case "tailnet.exemplo.com":
      return [{ address: "100.101.102.103", family: 4 }];
    case "metadata.exemplo.com":
      return [{ address: "169.254.169.254", family: 4 }];
    case "ula.exemplo.com":
      return [{ address: "fd7a:115c:a1e0::1", family: 6 }];
    default:
      throw new Error("ENOTFOUND");
  }
};

interface Call {
  url: string;
  method: string;
  body?: Record<string, unknown>;
}

type Handler = (call: Call, init: RequestInit) => Response | Promise<Response>;

function fake(handler: Handler) {
  const calls: Call[] = [];
  const fetch: FirecrawlFetch = async (url, init) => {
    const call: Call = {
      url,
      method: init.method ?? "GET",
      ...(typeof init.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}),
    };
    calls.push(call);
    return handler(call, init);
  };
  return { calls, fetch };
}

const ok = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function client(fetch: FirecrawlFetch, extra: Partial<FirecrawlClientOptions> = {}) {
  return createFirecrawlClient({
    baseUrl: BASE,
    fetch,
    resolve: dns,
    pollIntervalMs: 1,
    sleep: async () => {},
    ...extra,
  });
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof FirecrawlError) return error.code;
    throw error;
  }
  throw new Error("esperava falha");
}

const scrapeOk = (markdown: string, url = "https://site.exemplo.com/artigo", title = "Artigo") =>
  ok({ success: true, data: { markdown, metadata: { title, url, sourceURL: url, statusCode: 200 } } });

describe("guard antes do Firecrawl", () => {
  const refused = [
    ["IPv4 privado literal", "http://10.0.0.5/"],
    ["loopback", "http://127.0.0.1/"],
    ["localhost", "http://localhost/"],
    ["nome de serviço do compose", "http://postgres:5432/"],
    ["o próprio Firecrawl", "http://firecrawl-api:3002/"],
    ["tailnet literal", "https://100.101.102.103/"],
    ["nome .internal", "https://vps.tailnet.internal/"],
    ["metadata literal", "http://169.254.169.254/latest/meta-data/"],
    ["IPv6 ULA literal", "http://[fd00::1]/"],
    ["IPv6 da tailnet", "http://[fd7a:115c:a1e0::1]/"],
    ["IPv4 mapeado em IPv6", "http://[::ffff:10.0.0.5]/"],
    ["nome que resolve para privado", "https://privado.exemplo.com/"],
    ["nome com um endereço privado entre os públicos", "https://misto.exemplo.com/"],
    ["nome que resolve para a tailnet", "https://tailnet.exemplo.com/"],
    ["nome que resolve para metadata", "https://metadata.exemplo.com/"],
    ["nome que resolve para ULA", "https://ula.exemplo.com/"],
    ["nome que não resolve", "https://nao-existe.exemplo.com/"],
    ["porta fora de 80/443", "https://site.exemplo.com:8443/"],
    ["porta 22", "http://site.exemplo.com:22/"],
    ["credencial na URL", "https://usuario:senha@site.exemplo.com/"],
    ["só usuário na URL", "https://usuario@site.exemplo.com/"],
    ["esquema ftp", "ftp://site.exemplo.com/"],
    ["esquema file", "file:///etc/passwd"],
    ["esquema javascript", "javascript:alert(1)"],
    ["URL inválida", "não é url"],
  ] as const;

  for (const [label, url] of refused) {
    test(`scrape recusa ${label} sem chamar o Firecrawl`, async () => {
      const { calls, fetch } = fake(() => scrapeOk("nunca"));
      expect(await failure(client(fetch).scrape(url))).toBe("blocked_target");
      expect(calls).toHaveLength(0);
    });
  }

  test("crawl recusa URL privada sem chamar o Firecrawl", async () => {
    const { calls, fetch } = fake(() => ok({ success: true, id: crypto.randomUUID() }));
    expect(await failure(client(fetch).crawl("https://privado.exemplo.com/"))).toBe("blocked_target");
    expect(await failure(client(fetch).crawl("http://169.254.169.254/"))).toBe("blocked_target");
    expect(calls).toHaveLength(0);
  });

  test("aceita http na 80, https na 443 e IPv6 global", async () => {
    const { calls, fetch } = fake((call) => scrapeOk("# Olá", String(call.body?.url)));
    const c = client(fetch);
    await c.scrape("http://site.exemplo.com/");
    await c.scrape("https://site.exemplo.com:443/a");
    await c.scrape("http://site.exemplo.com:80/b");
    await c.scrape("https://v6.exemplo.com/");
    expect(calls.map((call) => call.body?.url)).toEqual([
      "http://site.exemplo.com/",
      "https://site.exemplo.com/a",
      "http://site.exemplo.com/b",
      "https://v6.exemplo.com/",
    ]);
  });
});

describe("scrape", () => {
  test("pede Markdown e conteúdo principal ao /v2/scrape e devolve a página", async () => {
    const { calls, fetch } = fake(() => scrapeOk("# Título\n\ntexto"));
    const page = await client(fetch).scrape("https://site.exemplo.com/artigo");
    expect(page).toEqual({
      url: "https://site.exemplo.com/artigo",
      title: "Artigo",
      markdown: "# Título\n\ntexto",
      truncated: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/v2/scrape`);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toMatchObject({
      url: "https://site.exemplo.com/artigo",
      formats: ["markdown"],
      onlyMainContent: true,
    });
  });

  test("corta o Markdown em 100 KB sem partir caractere e marca truncated", async () => {
    const big = "é".repeat(80 * 1024); // 160 KB em UTF-8
    const { fetch } = fake(() => scrapeOk(big));
    const page = await client(fetch).scrape("https://site.exemplo.com/");
    expect(page.truncated).toBe(true);
    const bytes = new TextEncoder().encode(page.markdown).length;
    expect(bytes).toBeLessThanOrEqual(100 * 1024);
    expect(bytes).toBeGreaterThan(100 * 1024 - 4);
    expect(page.markdown).not.toContain("�");
  });

  test("página final fora do público (redirecionamento para privado) não é entregue", async () => {
    const { fetch } = fake(() => scrapeOk("segredo interno", "http://10.0.0.5/admin"));
    expect(await failure(client(fetch).scrape("https://site.exemplo.com/"))).toBe("blocked_target");
  });

  test("429 do Firecrawl vira rate_limited, sem o texto dele", async () => {
    const { fetch } = fake(() => ok({ success: false, error: "Rate limit exceeded for site.exemplo.com" }, 429));
    const error = await client(fetch)
      .scrape("https://site.exemplo.com/")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FirecrawlError);
    expect((error as FirecrawlError).code).toBe("rate_limited");
    expect((error as Error).message).toBe("rate_limited");
  });

  test("408 do Firecrawl vira timeout", async () => {
    const { fetch } = fake(() => ok({ success: false, code: "SCRAPE_TIMEOUT" }, 408));
    expect(await failure(client(fetch).scrape("https://site.exemplo.com/"))).toBe("timeout");
  });

  test("prazo esgotado do nosso lado vira timeout", async () => {
    const { fetch } = fake(
      (_call, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    );
    const c = client(fetch, { limits: { readTimeoutMs: 20 } });
    expect(await failure(c.scrape("https://site.exemplo.com/"))).toBe("timeout");
  });

  test("Firecrawl fora do ar (conexão recusada) vira firecrawl_unavailable", async () => {
    const { fetch } = fake(() => {
      throw new TypeError("ECONNREFUSED firecrawl-api:3002");
    });
    const error = await client(fetch)
      .scrape("https://site.exemplo.com/")
      .catch((e: unknown) => e);
    expect((error as FirecrawlError).code).toBe("firecrawl_unavailable");
    expect((error as Error).message).not.toContain("firecrawl-api");
  });

  test("500, resposta sem sucesso, JSON inválido e corpo grande demais viram firecrawl_unavailable", async () => {
    for (const response of [
      () => ok({ success: false, error: "SCRAPE_ALL_ENGINES_FAILED" }, 500),
      () => ok({ success: false }),
      () => new Response("<html>erro</html>", { status: 200 }),
      () => ok({ success: true, data: { markdown: "x".repeat(4096) } }),
    ]) {
      const { fetch } = fake(response);
      const c = client(fetch, { limits: { responseMaxBytes: 1024 } });
      expect(await failure(c.scrape("https://site.exemplo.com/"))).toBe("firecrawl_unavailable");
    }
  });
});

describe("crawl", () => {
  const id = "0c9f3b1e-2a4d-4c55-9e1a-7b6f0d2c8a11";

  function crawlFirecrawl(pages: Array<{ url: string; markdown: string; title?: string }>, polls = 2) {
    let seen = 0;
    return fake((call) => {
      if (call.method === "POST" && call.url === `${BASE}/v2/crawl`) return ok({ success: true, id, url: "" });
      if (call.method === "GET" && call.url === `${BASE}/v2/crawl/${id}`) {
        seen++;
        if (seen < polls) return ok({ success: true, status: "scraping", total: pages.length, completed: 0, data: [] });
        return ok({
          success: true,
          status: "completed",
          total: pages.length,
          completed: pages.length,
          data: pages.map((p) => ({ markdown: p.markdown, metadata: { url: p.url, title: p.title } })),
        });
      }
      if (call.method === "DELETE") return ok({ success: true });
      return ok({ success: false }, 404);
    });
  }

  test("inicia o job no /v2/crawl preso ao host inicial e acompanha até completar", async () => {
    const { calls, fetch } = crawlFirecrawl([
      { url: "https://site.exemplo.com/", markdown: "# Início", title: "Início" },
      { url: "https://site.exemplo.com/sobre", markdown: "# Sobre" },
    ]);
    const result = await client(fetch).crawl("https://site.exemplo.com/", { limit: 5, includePaths: ["^/sobre"] });
    expect(result).toEqual({
      pages: [
        { url: "https://site.exemplo.com/", title: "Início", markdown: "# Início", truncated: false },
        { url: "https://site.exemplo.com/sobre", markdown: "# Sobre", truncated: false },
      ],
      truncated: false,
    });
    expect(calls[0]?.body).toMatchObject({
      url: "https://site.exemplo.com/",
      limit: 5,
      includePaths: ["^/sobre"],
      allowSubdomains: false,
      allowExternalLinks: false,
      crawlEntireDomain: false,
      scrapeOptions: { formats: ["markdown"], onlyMainContent: true },
    });
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
  });

  test("descarta páginas de outro host ou internas, mesmo que o Firecrawl as devolva", async () => {
    const { fetch } = crawlFirecrawl([
      { url: "https://site.exemplo.com/a", markdown: "a" },
      { url: "https://outro.exemplo.com/b", markdown: "b" },
      { url: "https://sub.site.exemplo.com/c", markdown: "c" },
      { url: "http://10.0.0.5/d", markdown: "d" },
    ]);
    const result = await client(fetch).crawl("https://site.exemplo.com/");
    expect(result.pages.map((p) => p.url)).toEqual(["https://site.exemplo.com/a"]);
  });

  test("para no limite de páginas e marca truncated", async () => {
    const pages = Array.from({ length: 25 }, (_, i) => ({ url: `https://site.exemplo.com/p${i}`, markdown: `p${i}` }));
    const { fetch } = crawlFirecrawl(pages);
    const full = await client(fetch).crawl("https://site.exemplo.com/");
    expect(full.pages).toHaveLength(20);
    expect(full.truncated).toBe(true);
    const { fetch: fetch3 } = crawlFirecrawl(pages);
    const three = await client(fetch3).crawl("https://site.exemplo.com/", { limit: 3 });
    expect(three.pages).toHaveLength(3);
  });

  test("corta em 100 KB por página e 400 KB por chamada", async () => {
    const pages = Array.from({ length: 6 }, (_, i) => ({
      url: `https://site.exemplo.com/p${i}`,
      markdown: "x".repeat(150 * 1024),
    }));
    const { fetch } = crawlFirecrawl(pages);
    const result = await client(fetch).crawl("https://site.exemplo.com/");
    expect(result.truncated).toBe(true);
    const sizes = result.pages.map((p) => p.markdown.length);
    expect(sizes).toEqual([100 * 1024, 100 * 1024, 100 * 1024, 100 * 1024]);
    expect(result.pages.every((p) => p.truncated)).toBe(true);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(400 * 1024);
  });

  test("segue a paginação só dentro do mesmo job no próprio Firecrawl", async () => {
    const { calls, fetch } = fake((call) => {
      if (call.method === "POST") return ok({ success: true, id });
      if (call.url === `${BASE}/v2/crawl/${id}`)
        return ok({
          success: true,
          status: "completed",
          data: [{ markdown: "1", metadata: { url: "https://site.exemplo.com/1" } }],
          next: `${BASE}/v2/crawl/${id}?skip=1`,
        });
      if (call.url === `${BASE}/v2/crawl/${id}?skip=1`)
        return ok({
          success: true,
          status: "completed",
          data: [{ markdown: "2", metadata: { url: "https://site.exemplo.com/2" } }],
          next: "https://atacante.exemplo.com/v2/crawl/x",
        });
      return ok({ success: false }, 404);
    });
    const result = await client(fetch).crawl("https://site.exemplo.com/");
    expect(result.pages.map((p) => p.markdown)).toEqual(["1", "2"]);
    expect(result.truncated).toBe(true);
    expect(calls.some((c) => c.url.includes("atacante"))).toBe(false);
  });

  test("job que falha vira firecrawl_unavailable; prazo esgotado vira timeout e cancela o job", async () => {
    const failed = fake((call) =>
      call.method === "POST" ? ok({ success: true, id }) : ok({ success: true, status: "failed" }),
    );
    expect(await failure(client(failed.fetch).crawl("https://site.exemplo.com/"))).toBe("firecrawl_unavailable");

    const slow = fake((call) => {
      if (call.method === "POST") return ok({ success: true, id });
      if (call.method === "DELETE") return ok({ success: true });
      return ok({ success: true, status: "scraping", data: [] });
    });
    const c = client(slow.fetch, {
      limits: { crawlTimeoutMs: 30 },
      sleep: (ms, signal) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(resolve, ms);
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(signal.reason);
          });
        }),
      pollIntervalMs: 10,
    });
    expect(await failure(c.crawl("https://site.exemplo.com/"))).toBe("timeout");
    await Bun.sleep(5);
    expect(slow.calls.some((call) => call.method === "DELETE" && call.url === `${BASE}/v2/crawl/${id}`)).toBe(true);
  });

  test("429 ao iniciar vira rate_limited; id estranho vira firecrawl_unavailable", async () => {
    const limited = fake(() => ok({ success: false }, 429));
    expect(await failure(client(limited.fetch).crawl("https://site.exemplo.com/"))).toBe("rate_limited");
    const weird = fake(() => ok({ success: true, id: "../../admin" }));
    expect(await failure(client(weird.fetch).crawl("https://site.exemplo.com/"))).toBe("firecrawl_unavailable");
    expect(weird.calls).toHaveLength(1);
  });

  test("limite e includePaths fora da faixa são recusados antes de qualquer pedido", async () => {
    const { calls, fetch } = fake(() => ok({ success: true, id }));
    const c = client(fetch);
    for (const options of [
      { limit: 0 },
      { limit: 21 },
      { limit: 2.5 },
      { includePaths: [""] },
      { includePaths: ["a".repeat(201)] },
      { includePaths: Array.from({ length: 21 }, () => "^/a") },
      { includePaths: ["^/a\n"] },
    ]) {
      await expect(c.crawl("https://site.exemplo.com/", options)).rejects.toThrow(RangeError);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("utilitários", () => {
  test("truncateUtf8 respeita o limite de bytes e os caracteres", () => {
    expect(truncateUtf8("abc", 10)).toEqual({ text: "abc", truncated: false });
    expect(truncateUtf8("abcdef", 3)).toEqual({ text: "abc", truncated: true });
    expect(truncateUtf8("aé", 2)).toEqual({ text: "a", truncated: true });
    expect(truncateUtf8("a😀b", 4)).toEqual({ text: "a", truncated: true });
    expect(truncateUtf8("a😀b", 5)).toEqual({ text: "a😀", truncated: true });
  });

  test("FIRECRAWL_URL: só http(s)://host:porta, sem credenciais nem caminho", () => {
    expect(firecrawlUrlFromEnv(undefined)).toBeUndefined();
    expect(firecrawlUrlFromEnv("  ")).toBeUndefined();
    expect(firecrawlUrlFromEnv("http://firecrawl-api:3002")).toBe("http://firecrawl-api:3002");
    expect(firecrawlUrlFromEnv("http://firecrawl-api:3002/")).toBe("http://firecrawl-api:3002");
    for (const bad of [
      "firecrawl-api:3002",
      "http://u:s@firecrawl-api:3002",
      "http://firecrawl-api:3002/v2",
      "ftp://x",
    ])
      expect(() => firecrawlUrlFromEnv(bad)).toThrow();
  });
});
