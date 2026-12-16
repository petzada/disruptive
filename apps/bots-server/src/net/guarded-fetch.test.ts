// Saída protegida do servidor (spec M4-01 §Testes obrigatórios 4; issue #282), com resolvedor e transporte falsos.
import { describe, expect, test } from "bun:test";
import {
  checkTarget,
  createGuardedFetch,
  type DnsResolve,
  egressProxyFromEnv,
  GuardedFetchError,
  isBlockedAddress,
  type RawFetch,
} from "./guarded-fetch.ts";

const dns =
  (table: Record<string, string[]>): DnsResolve =>
  async (host) =>
    (table[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

const publicDns = dns({
  "api.servico.com": ["142.250.79.42"],
  "outro.servico.com": ["151.101.1.69"],
  "v6.servico.com": ["2606:4700::6810:84e5"],
  "privado.servico.com": ["10.0.0.7"],
  "tailnet.servico.com": ["100.101.102.103"],
  "metadata.servico.com": ["169.254.169.254"],
  "ula.servico.com": ["fd7a:115c:a1e0::1"],
  "misto.servico.com": ["142.250.79.42", "192.168.0.10"],
  "loop.servico.com": ["127.0.0.1"],
  "mapeado.servico.com": ["::ffff:10.0.0.1"],
});

interface Hop {
  url: string;
  init: RequestInit & { proxy?: string };
}

function transport(responses: Record<string, () => Response>): { fetch: RawFetch; hops: Hop[] } {
  const hops: Hop[] = [];
  return {
    hops,
    fetch: async (url, init) => {
      hops.push({ url, init });
      const make = responses[url];
      if (!make) throw new Error(`sem resposta para ${url}`);
      return make();
    },
  };
}

const redirect = (status: number, location: string) => () => new Response(null, { status, headers: { location } });
const ok = () => new Response("ok", { status: 200 });

async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error instanceof GuardedFetchError ? error.code : "outro";
  }
}

describe("checagem de destino", () => {
  test("recusa privados, loopback, tailnet, metadata, link-local, IPv6 ULA e mapeado", () => {
    for (const ip of [
      "10.1.2.3",
      "172.20.0.5",
      "192.168.1.1",
      "127.0.0.1",
      "100.64.0.1",
      "100.127.255.254",
      "169.254.169.254",
      "0.0.0.0",
      "::1",
      "fe80::1",
      "fd7a:115c:a1e0::1",
      "fc00::1",
      "::ffff:127.0.0.1",
      "::ffff:a9fe:a9fe",
      "ff02::1",
      "2001:db8::1",
      "nao-e-ip",
    ])
      expect(isBlockedAddress(ip), ip).toBe(true);
    for (const ip of ["142.250.79.42", "100.128.0.1", "2606:4700::6810:84e5"])
      expect(isBlockedAddress(ip), ip).toBe(false);
  });

  test("nomes que resolvem para endereço interno são recusados depois de resolver", async () => {
    for (const host of [
      "privado.servico.com",
      "tailnet.servico.com",
      "metadata.servico.com",
      "ula.servico.com",
      "misto.servico.com",
      "loop.servico.com",
      "mapeado.servico.com",
    ])
      expect(await checkTarget(`https://${host}/x`, { resolve: publicDns }), host).toEqual({
        ok: false,
        reason: "blocked",
      });
    expect(await checkTarget("https://sem-dns.servico.com/x", { resolve: publicDns })).toEqual({
      ok: false,
      reason: "unreachable",
    });
    expect(await checkTarget("https://api.servico.com/x", { resolve: publicDns })).toMatchObject({ ok: true });
    expect(await checkTarget("https://v6.servico.com/x", { resolve: publicDns })).toMatchObject({ ok: true });
  });

  test("só https, sem credenciais, porta 443 salvo permissão, sem nomes internos", async () => {
    for (const url of [
      "http://api.servico.com/x",
      "ftp://api.servico.com/x",
      "https://user:senha@api.servico.com/x",
      "https://api.servico.com:8443/x",
      "https://localhost/x",
      "https://bots-server/x",
      "https://egress-server/x",
      "https://printer.local/x",
      "https://servico.internal/x",
      "https://[::1]/x",
      "https://169.254.169.254/latest/meta-data",
    ])
      expect((await checkTarget(url, { resolve: publicDns })).ok, url).toBe(false);
    expect(
      (await checkTarget("https://api.servico.com:993/x", { resolve: publicDns, allowedPorts: new Set([443, 993]) }))
        .ok,
    ).toBe(true);
  });

  test("resolvedor que falha ou demora é tratado como inalcançável", async () => {
    const slow: DnsResolve = () => new Promise(() => {});
    expect(await checkTarget("https://api.servico.com/x", { resolve: slow, resolveTimeoutMs: 10 })).toEqual({
      ok: false,
      reason: "unreachable",
    });
    const broken: DnsResolve = async () => {
      throw new Error("ENOTFOUND");
    };
    expect(await checkTarget("https://api.servico.com/x", { resolve: broken })).toEqual({
      ok: false,
      reason: "unreachable",
    });
  });
});

describe("fetch protegido", () => {
  test("destino interno é recusado antes de qualquer conexão", async () => {
    const t = transport({});
    const guarded = createGuardedFetch({ resolve: publicDns, fetch: t.fetch });
    expect(await refusal(guarded("https://metadata.servico.com/token"))).toBe("blocked");
    expect(await refusal(guarded("http://api.servico.com/"))).toBe("invalid_url");
    expect(t.hops).toEqual([]);
  });

  test("redirecionamento para privado, tailnet ou metadata é recusado sem segui-lo", async () => {
    for (const location of [
      "https://privado.servico.com/x",
      "https://tailnet.servico.com/x",
      "https://169.254.169.254/latest/meta-data",
      "http://api.servico.com/x",
      "https://ula.servico.com/x",
    ]) {
      const t = transport({ "https://api.servico.com/a": redirect(302, location) });
      const guarded = createGuardedFetch({ resolve: publicDns, fetch: t.fetch });
      expect(await refusal(guarded("https://api.servico.com/a")), location).not.toBeUndefined();
      expect(t.hops.map((h) => h.url)).toEqual(["https://api.servico.com/a"]);
      expect(t.hops[0]?.init.redirect).toBe("manual");
    }
  });

  test("redirecionamento público é seguido, rechecado, sem credenciais para outra origem e com limite", async () => {
    const t = transport({
      "https://api.servico.com/a": redirect(307, "/b"),
      "https://api.servico.com/b": redirect(303, "https://outro.servico.com/c"),
      "https://outro.servico.com/c": ok,
    });
    const guarded = createGuardedFetch({ resolve: publicDns, fetch: t.fetch, proxy: "http://egress-server:3128" });
    const response = await guarded("https://api.servico.com/a", {
      method: "POST",
      body: "x",
      headers: { authorization: "Bearer sentinela" },
    });
    expect(response.status).toBe(200);
    expect(t.hops.map((h) => [h.url, h.init.method])).toEqual([
      ["https://api.servico.com/a", "POST"],
      ["https://api.servico.com/b", "POST"],
      ["https://outro.servico.com/c", "GET"],
    ]);
    // Todo salto sai pelo proxy de saída.
    for (const hop of t.hops) expect(hop.init.proxy).toBe("http://egress-server:3128");
    expect(new Headers(t.hops[1]?.init.headers).get("authorization")).toBe("Bearer sentinela");
    expect(new Headers(t.hops[2]?.init.headers).get("authorization")).toBeNull();
    expect(t.hops[2]?.init.body).toBeUndefined();

    const loop = transport({ "https://api.servico.com/a": redirect(302, "https://api.servico.com/a") });
    const limited = createGuardedFetch({ resolve: publicDns, fetch: loop.fetch, maxRedirects: 3 });
    expect(await refusal(limited("https://api.servico.com/a"))).toBe("too_many_redirects");
    expect(loop.hops).toHaveLength(4);
  });

  test("a recusa nunca carrega a URL nem dados do pedido", async () => {
    const guarded = createGuardedFetch({ resolve: publicDns, fetch: transport({}).fetch });
    try {
      await guarded("https://privado.servico.com/caminho?token=sentinela");
      throw new Error("deveria recusar");
    } catch (error) {
      expect(String(error)).not.toContain("sentinela");
      expect(String(error)).not.toContain("privado");
    }
  });

  test("proxy de saída da configuração", () => {
    expect(egressProxyFromEnv(undefined)).toBeUndefined();
    expect(egressProxyFromEnv("  ")).toBeUndefined();
    expect(egressProxyFromEnv("http://egress-server:3128")).toBe("http://egress-server:3128");
    for (const bad of [
      "https://egress-server:3128",
      "http://user:x@egress-server:3128",
      "egress-server:3128",
      "http://x",
    ])
      expect(() => egressProxyFromEnv(bad), bad).toThrow();
  });
});

describe("esquemas permitidos (Firecrawl, spec M4-04)", () => {
  test("padrão continua só HTTPS; http só com o esquema e a porta 80 liberados", async () => {
    expect(await checkTarget("http://api.servico.com/x", { resolve: publicDns })).toEqual({
      ok: false,
      reason: "invalid_url",
    });
    const web = { resolve: publicDns, allowedProtocols: new Set(["http:", "https:"]) };
    expect((await checkTarget("http://api.servico.com/x", web)).ok).toBe(false);
    const withPort80 = { ...web, allowedPorts: new Set([80, 443]) };
    expect((await checkTarget("http://api.servico.com/x", withPort80)).ok).toBe(true);
    expect((await checkTarget("https://api.servico.com/x", withPort80)).ok).toBe(true);
    for (const url of [
      "http://privado.servico.com/x",
      "http://10.0.0.7/x",
      "http://api.servico.com:8080/x",
      "ftp://api.servico.com/x",
    ])
      expect((await checkTarget(url, withPort80)).ok, url).toBe(false);
  });
});
