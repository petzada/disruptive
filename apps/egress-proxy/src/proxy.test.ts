// Testes obrigatórios do proxy de saída (spec M2-03): DNS misto, troca de endereço, redirecionamento, CONNECT e
// destino público permitido. Tudo com fixtures locais: o resolvedor é falso e todo endereço conferido é ligado a um
// servidor de teste no loopback. Nenhum pacote sai da máquina e nenhum endereço de terceiros é contatado.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { connect, createServer, type Server, type Socket } from "node:net";
import { type EgressProxy, HEAD_MAX, type ProxyEvent, startEgressProxy, targetOf } from "./proxy.ts";
import type { ResolvedAddress } from "./target.ts";
import { CGNAT_V4, TAILNET_V6, v4Borders, v6Borders } from "./testing/ranges.ts";

const PUBLIC_V4 = "45.33.10.20";
const PUBLIC_V4_B = "45.33.10.21";
const PUBLIC_V6 = "2606:4700:10::6816:1";
// Bordas das faixas da tailnet, derivadas dos prefixos (nenhum endereço de nó, nem sintético).
const CGNAT = v4Borders(CGNAT_V4);
const TAILNET = v6Borders(TAILNET_V6);

/** O que o servidor HTTP de teste recebeu, por pedido. */
const httpSeen: string[] = [];
let httpFixture: Server;
let echoFixture: Server;
let httpPort = 0;
let echoPort = 0;

function listen(server: Server): Promise<number> {
  return new Promise((ok) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      ok(typeof address === "object" && address ? address.port : 0);
    });
  });
}

beforeAll(async () => {
  // Servidor HTTP de teste: guarda o cabeçalho recebido e responde conforme o caminho.
  httpFixture = createServer((socket) => {
    let buffer = "";
    let answered = false;
    socket.on("data", (chunk) => {
      if (answered) return;
      buffer += chunk.toString("latin1");
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buffer.slice(0, end);
      const path = head.split(" ")[1] ?? "";
      if (path.startsWith("/body")) {
        // Espera o corpo inteiro (Content-Length) e responde com o tamanho recebido.
        const length = Number(/\r\ncontent-length:\s*(\d+)/i.exec(head)?.[1] ?? "0");
        const received = buffer.length - (end + 4);
        if (received < length) return;
        answered = true;
        httpSeen.push(head);
        const body = `body ${received}`;
        socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
        return;
      }
      answered = true;
      httpSeen.push(head);
      if (path.startsWith("/redirect-metadata")) {
        socket.end(
          "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\n\r\n",
        );
      } else if (path.startsWith("/redirect-name")) {
        socket.end("HTTP/1.1 301 Moved\r\nLocation: http://rebind.fixture.net/\r\nContent-Length: 0\r\n\r\n");
      } else {
        const body = `fixture-ok ${path}`;
        socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      }
    });
    socket.on("error", () => socket.destroy());
  });
  // Servidor de eco: o que entrar pelo túnel do CONNECT volta igual.
  echoFixture = createServer((socket) => {
    socket.on("data", (chunk) => socket.write(chunk));
    socket.on("error", () => socket.destroy());
  });
  httpPort = await listen(httpFixture);
  echoPort = await listen(echoFixture);
});

afterAll(async () => {
  await new Promise<void>((ok) => httpFixture.close(() => ok()));
  await new Promise<void>((ok) => echoFixture.close(() => ok()));
});

/** Resolvedor de teste: tabela fixa ou função, com registro de cada consulta. */
type Table = Record<string, ResolvedAddress[] | (() => ResolvedAddress[])>;
const v4 = (address: string): ResolvedAddress => ({ address, family: 4 });
const v6 = (address: string): ResolvedAddress => ({ address, family: 6 });

interface Harness {
  proxy: EgressProxy;
  /** Cada conexão de saída: endereço e porta pedidos ao "mundo". */
  dials: { address: string; port: number }[];
  resolved: string[];
  events: ProxyEvent[];
}

let current: Harness | null = null;

async function harness(
  table: Table,
  extra: { maxConnections?: number; resolveTimeoutMs?: number; refuse?: boolean } = {},
): Promise<Harness> {
  const dials: Harness["dials"] = [];
  const resolved: string[] = [];
  const events: ProxyEvent[] = [];
  const proxy = await startEgressProxy({
    host: "127.0.0.1",
    port: 0,
    allowedPorts: new Set([80, 443]),
    ...(extra.maxConnections ? { maxConnections: extra.maxConnections } : {}),
    resolveTimeoutMs: extra.resolveTimeoutMs ?? 500,
    resolve: async (host) => {
      resolved.push(host);
      const entry = table[host];
      if (entry === undefined) throw new Error("ENOTFOUND");
      return typeof entry === "function" ? entry() : entry;
    },
    // O "mundo": porta 80 cai no servidor HTTP de teste, 443 no eco. Recusa: uma porta sem ninguém.
    connectTo: (address, port) => {
      dials.push({ address, port });
      const target = extra.refuse ? 1 : port === 443 ? echoPort : httpPort;
      return connect({ host: "127.0.0.1", port: target });
    },
    onEvent: (event) => events.push(event),
  });
  current = { proxy, dials, resolved, events };
  return current;
}

afterEach(async () => {
  await current?.proxy.close();
  current = null;
  httpSeen.length = 0;
});

/** Manda bytes crus ao proxy e devolve tudo o que voltou até a conexão fechar. */
function raw(port: number, data: string, timeoutMs = 3_000): Promise<string> {
  return new Promise((ok, fail) => {
    const socket = connect({ host: "127.0.0.1", port });
    let out = "";
    const timer = setTimeout(() => {
      socket.destroy();
      fail(new Error(`sem resposta: ${out}`));
    }, timeoutMs);
    socket.on("connect", () => socket.write(data));
    socket.on("data", (chunk) => {
      out += chunk.toString("latin1");
    });
    socket.on("close", () => {
      clearTimeout(timer);
      ok(out);
    });
    socket.on("error", () => {});
  });
}

const get = (port: number, url: string, headers: string[] = []) =>
  raw(port, [`GET ${url} HTTP/1.1`, `Host: ${new URL(url).host}`, ...headers, "", ""].join("\r\n"));

const status = (response: string) => response.split("\r\n")[0] ?? "";

/** Abre um túnel CONNECT, manda `payload` por ele e devolve a linha de status e o que voltou pelo túnel. */
function tunnel(port: number, target: string, payload: string): Promise<{ status: string; echoed: string }> {
  return new Promise((ok, fail) => {
    const socket: Socket = connect({ host: "127.0.0.1", port });
    let out = "";
    let line = "";
    const timer = setTimeout(() => {
      socket.destroy();
      fail(new Error(`túnel sem resposta: ${out}`));
    }, 3_000);
    const done = () => {
      clearTimeout(timer);
      socket.destroy();
      ok({ status: line, echoed: out });
    };
    socket.on("connect", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    socket.on("data", (chunk) => {
      out += chunk.toString("latin1");
      if (!line) {
        const end = out.indexOf("\r\n\r\n");
        if (end < 0) return;
        line = out.split("\r\n")[0] ?? "";
        out = out.slice(end + 4);
        if (!line.includes(" 200 ")) return done();
        socket.write(payload);
      }
      if (out.length >= payload.length) done();
    });
    socket.on("close", done);
    socket.on("error", () => {});
  });
}

describe("destino público permitido", () => {
  test("HTTP por nome: resolve uma vez e conecta no endereço conferido", async () => {
    const h = await harness({ "site.fixture.net": [v4(PUBLIC_V4)] });
    const response = await get(h.proxy.port, "http://site.fixture.net/hello?x=1", [
      "Proxy-Authorization: Basic Zm9vOmJhcg==",
      "Proxy-Connection: keep-alive",
    ]);
    expect(status(response)).toBe("HTTP/1.1 200 OK");
    expect(response).toContain("fixture-ok /hello?x=1");
    expect(h.resolved).toEqual(["site.fixture.net"]);
    expect(h.dials).toEqual([{ address: PUBLIC_V4, port: 80 }]);
    // O destino recebe a forma de origem, sem as credenciais nem os cabeçalhos do proxy.
    const seen = httpSeen[0] ?? "";
    expect(seen.split("\r\n")[0]).toBe("GET /hello?x=1 HTTP/1.1");
    expect(seen).toContain("Host: site.fixture.net");
    expect(seen).toContain("Connection: close");
    expect(seen.toLowerCase()).not.toContain("proxy-authorization");
    expect(seen.toLowerCase()).not.toContain("proxy-connection");
  });

  test("corpo grande com cabeçalho pequeno passa inteiro (o limite não conta o corpo)", async () => {
    const h = await harness({ "site.fixture.net": [v4(PUBLIC_V4)] });
    const size = HEAD_MAX * 4 + 123;
    const request = [
      "POST http://site.fixture.net/body HTTP/1.1",
      "Host: site.fixture.net",
      `Content-Length: ${size}`,
      "",
      "c".repeat(size),
    ].join("\r\n");
    const response = await raw(h.proxy.port, request, 5_000);
    expect(status(response)).toBe("HTTP/1.1 200 OK");
    expect(response).toContain(`body ${size}`);
    expect(h.dials).toEqual([{ address: PUBLIC_V4, port: 80 }]);
  });

  test("CONNECT por nome abre o túnel até o endereço conferido", async () => {
    const h = await harness({ "api.fixture.net": [v4(PUBLIC_V4)] });
    const result = await tunnel(h.proxy.port, "api.fixture.net:443", "ping-tls");
    expect(result.status).toBe("HTTP/1.1 200 Connection Established");
    expect(result.echoed).toBe("ping-tls");
    expect(h.dials).toEqual([{ address: PUBLIC_V4, port: 443 }]);
  });

  test("CONNECT para IPv6 público literal", async () => {
    const h = await harness({});
    const result = await tunnel(h.proxy.port, `[${PUBLIC_V6}]:443`, "v6");
    expect(result.status).toBe("HTTP/1.1 200 Connection Established");
    expect(h.resolved).toEqual([]);
    expect(h.dials).toEqual([{ address: PUBLIC_V6, port: 443 }]);
  });

  test("prefere o IPv4 quando o nome tem os dois, todos públicos", async () => {
    const h = await harness({ "dual.fixture.net": [v6(PUBLIC_V6), v4(PUBLIC_V4)] });
    const response = await get(h.proxy.port, "http://dual.fixture.net/");
    expect(status(response)).toBe("HTTP/1.1 200 OK");
    expect(h.dials).toEqual([{ address: PUBLIC_V4, port: 80 }]);
  });
});

describe("DNS misto", () => {
  const mixes: Record<string, ResolvedAddress[]> = {
    "privado IPv4": [v4(PUBLIC_V4), v4("10.0.0.5")],
    "privado primeiro": [v4("192.168.0.10"), v4(PUBLIC_V4)],
    loopback: [v4(PUBLIC_V4), v4("127.0.0.1")],
    metadata: [v4(PUBLIC_V4), v4("169.254.169.254")],
    "tailnet (início)": [v4(PUBLIC_V4), v4(CGNAT.first)],
    "tailnet (fim)": [v4(PUBLIC_V4), v4(CGNAT.last)],
    "loopback IPv6": [v4(PUBLIC_V4), v6("::1")],
    "tailnet IPv6 (início)": [v6(PUBLIC_V6), v6(TAILNET.first)],
    "tailnet IPv6 (fim)": [v6(PUBLIC_V6), v6(TAILNET.last)],
    "ULA genérica": [v6(PUBLIC_V6), v6("fd00::1")],
    "IPv4 mapeado": [v4(PUBLIC_V4), v6("::ffff:7f00:1")],
    "link-local IPv6": [v6(PUBLIC_V6), v6("fe80::1")],
    "rede do Docker": [v4(PUBLIC_V4), v4("172.18.0.3")],
  };
  for (const [name, addresses] of Object.entries(mixes)) {
    test(`recusa nome com um endereço público e um interno (${name})`, async () => {
      const h = await harness({ "mixed.fixture.net": addresses });
      expect(status(await get(h.proxy.port, "http://mixed.fixture.net/"))).toBe("HTTP/1.1 403 Forbidden");
      const result = await tunnel(h.proxy.port, "mixed.fixture.net:443", "x");
      expect(result.status).toBe("HTTP/1.1 403 Forbidden");
      expect(h.dials).toEqual([]);
      expect(h.events).toContainEqual({ kind: "refused", reason: "blocked" });
    });
  }

  test("recusa resposta cuja família não bate com o endereço", async () => {
    const h = await harness({ "liar.fixture.net": [{ address: "::1", family: 4 }] });
    expect(status(await get(h.proxy.port, "http://liar.fixture.net/"))).toBe("HTTP/1.1 403 Forbidden");
    expect(h.dials).toEqual([]);
  });
});

describe("troca de endereço (DNS rebinding)", () => {
  test("conecta no endereço conferido, sem resolver o nome de novo", async () => {
    let calls = 0;
    // Primeira resposta pública, todas as outras internas: o proxy só pode usar a primeira.
    const h = await harness({
      "rebind.fixture.net": () => (calls++ === 0 ? [v4(PUBLIC_V4)] : [v4("127.0.0.1")]),
    });
    const first = await get(h.proxy.port, "http://rebind.fixture.net/a");
    expect(status(first)).toBe("HTTP/1.1 200 OK");
    expect(h.resolved).toEqual(["rebind.fixture.net"]);
    expect(h.dials).toEqual([{ address: PUBLIC_V4, port: 80 }]);
    // O próximo pedido resolve de novo e a troca para um interno é recusada antes de conectar.
    const second = await get(h.proxy.port, "http://rebind.fixture.net/b");
    expect(status(second)).toBe("HTTP/1.1 403 Forbidden");
    expect(h.dials).toHaveLength(1);
  });

  test("troca entre dois públicos segue o endereço conferido em cada pedido", async () => {
    let calls = 0;
    const h = await harness({ "flip.fixture.net": () => [v4(calls++ === 0 ? PUBLIC_V4 : PUBLIC_V4_B)] });
    await get(h.proxy.port, "http://flip.fixture.net/");
    await tunnel(h.proxy.port, "flip.fixture.net:443", "y");
    expect(h.dials).toEqual([
      { address: PUBLIC_V4, port: 80 },
      { address: PUBLIC_V4_B, port: 443 },
    ]);
  });
});

describe("redirecionamento", () => {
  test("não segue o 3xx: devolve ao bot, e o próximo pedido para o metadata é recusado", async () => {
    const h = await harness({ "site.fixture.net": [v4(PUBLIC_V4)] });
    const response = await get(h.proxy.port, "http://site.fixture.net/redirect-metadata");
    expect(status(response)).toBe("HTTP/1.1 302 Found");
    expect(response).toContain("Location: http://169.254.169.254/latest/meta-data/");
    expect(h.dials).toHaveLength(1);
    // O bot segue o Location pelo proxy, que confere de novo.
    const follow = await get(h.proxy.port, "http://169.254.169.254/latest/meta-data/");
    expect(status(follow)).toBe("HTTP/1.1 403 Forbidden");
    expect(h.dials).toHaveLength(1);
  });

  test("redirecionamento para um nome que resolve interno é recusado no pedido seguinte", async () => {
    const h = await harness({ "site.fixture.net": [v4(PUBLIC_V4)], "rebind.fixture.net": [v4("10.1.2.3")] });
    const response = await get(h.proxy.port, "http://site.fixture.net/redirect-name");
    expect(status(response)).toBe("HTTP/1.1 301 Moved");
    expect(status(await get(h.proxy.port, "http://rebind.fixture.net/"))).toBe("HTTP/1.1 403 Forbidden");
    expect(h.dials).toHaveLength(1);
  });
});

describe("CONNECT e HTTP para destinos internos", () => {
  const targets = [
    "127.0.0.1:443",
    "[::1]:443",
    "[::ffff:127.0.0.1]:443",
    "[::ffff:7f00:1]:443",
    "169.254.169.254:80",
    "[fd00:ec2::254]:80",
    `${CGNAT.first}:443`,
    `${CGNAT.last}:443`,
    `[${TAILNET.first}]:443`,
    `[${TAILNET.last}]:443`,
    "[fd00::1]:443",
    "10.0.0.1:443",
    "172.17.0.1:443",
    "192.168.0.1:443",
    "0.0.0.0:443",
    "[::]:443",
    "localhost:443",
    "metadata.google.internal:80",
    "printer.local:443",
    "bots-server:443",
    "postgres:443",
  ];
  for (const target of targets) {
    test(`recusa CONNECT ${target}`, async () => {
      const h = await harness({});
      const result = await tunnel(h.proxy.port, target, "z");
      expect(result.status).toBe("HTTP/1.1 403 Forbidden");
      expect(h.dials).toEqual([]);
      // Nomes internos nem chegam a ser resolvidos.
      expect(h.resolved).toEqual([]);
    });
  }

  test("recusa HTTP para IP interno literal", async () => {
    const h = await harness({});
    for (const url of ["http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/", "http://10.0.0.1/"]) {
      expect(status(await get(h.proxy.port, url))).toBe("HTTP/1.1 403 Forbidden");
    }
    expect(h.dials).toEqual([]);
  });
});

describe("pedidos recusados", () => {
  test("porta fora da lista", async () => {
    const h = await harness({ "site.fixture.net": [v4(PUBLIC_V4)] });
    expect((await tunnel(h.proxy.port, "site.fixture.net:22", "q")).status).toBe("HTTP/1.1 403 Forbidden");
    expect(status(await get(h.proxy.port, "http://site.fixture.net:25/"))).toBe("HTTP/1.1 403 Forbidden");
    expect(h.resolved).toEqual([]);
    expect(h.dials).toEqual([]);
  });

  test("formas de pedido que o proxy não aceita", async () => {
    const h = await harness({ "site.fixture.net": [v4(PUBLIC_V4)] });
    const bad = [
      "GET /relative HTTP/1.1\r\nHost: site.fixture.net\r\n\r\n",
      "GET https://site.fixture.net/ HTTP/1.1\r\n\r\n",
      "GET http://user:pass@site.fixture.net/ HTTP/1.1\r\n\r\n",
      "GET ftp://site.fixture.net/ HTTP/1.1\r\n\r\n",
      "CONNECT site.fixture.net HTTP/1.1\r\n\r\n",
      "CONNECT user@site.fixture.net:443 HTTP/1.1\r\n\r\n",
      "CONNECT site.fixture.net:99999 HTTP/1.1\r\n\r\n",
      "GET http://site.fixture.net/ HTTP/2.0\r\n\r\n",
      "get http://site.fixture.net/ HTTP/1.1\r\n\r\n",
      "lixo\r\n\r\n",
    ];
    for (const request of bad) {
      expect(status(await raw(h.proxy.port, request))).toBe("HTTP/1.1 400 Bad Request");
    }
    expect(h.dials).toEqual([]);
  });

  test("cabeçalho grande demais", async () => {
    const h = await harness({});
    const response = await raw(h.proxy.port, `GET http://site.fixture.net/ HTTP/1.1\r\nX: ${"a".repeat(70_000)}`);
    expect(status(response)).toBe("HTTP/1.1 431 Request Header Fields Too Large");
  });

  test("cabeçalho fragmentado cujo fim chega acima do limite", async () => {
    const h = await harness({ "site.fixture.net": [v4(PUBLIC_V4)] });
    const line = "GET http://site.fixture.net/ HTTP/1.1\r\nX: ";
    // Primeiro pedaço abaixo do limite; o segundo traz o fim do cabeçalho, que termina acima dele.
    const first = line + "a".repeat(HEAD_MAX - line.length - 100);
    const second = `${"b".repeat(200)}\r\n\r\n`;
    const response = await new Promise<string>((ok, fail) => {
      const socket = connect({ host: "127.0.0.1", port: h.proxy.port });
      let out = "";
      const timer = setTimeout(() => fail(new Error("sem resposta")), 3_000);
      socket.on("connect", () => {
        socket.write(first, () => setTimeout(() => socket.write(second), 50));
      });
      socket.on("data", (chunk) => {
        out += chunk.toString("latin1");
      });
      socket.on("close", () => {
        clearTimeout(timer);
        ok(out);
      });
      socket.on("error", () => {});
    });
    expect(status(response)).toBe("HTTP/1.1 431 Request Header Fields Too Large");
    expect(h.dials).toEqual([]);
  });

  test("cabeçalho exatamente no limite passa", async () => {
    const h = await harness({ "site.fixture.net": [v4(PUBLIC_V4)] });
    const start = "GET http://site.fixture.net/ HTTP/1.1\r\nHost: site.fixture.net\r\nX: ";
    const head = start + "a".repeat(HEAD_MAX - start.length);
    expect(head.length).toBe(HEAD_MAX);
    expect(status(await raw(h.proxy.port, `${head}\r\n\r\n`))).toBe("HTTP/1.1 200 OK");
    expect(status(await raw(h.proxy.port, `${head}a\r\n\r\n`))).toBe("HTTP/1.1 431 Request Header Fields Too Large");
  });

  test("nome que não resolve, sem endereços ou lento demais dá 502", async () => {
    const h = await harness(
      {
        "empty.fixture.net": [],
        "slow.fixture.net": () => {
          throw new Error("never");
        },
      },
      { resolveTimeoutMs: 100 },
    );
    for (const url of ["http://missing.fixture.net/", "http://empty.fixture.net/", "http://slow.fixture.net/"]) {
      expect(status(await get(h.proxy.port, url))).toBe("HTTP/1.1 502 Bad Gateway");
    }
    expect(h.dials).toEqual([]);
  });

  test("resolvedor que nunca responde dá 502 pelo prazo", async () => {
    const proxy = await startEgressProxy({
      host: "127.0.0.1",
      port: 0,
      resolveTimeoutMs: 100,
      resolve: () => new Promise(() => {}),
      connectTo: () => {
        throw new Error("não deveria conectar");
      },
    });
    try {
      expect(status(await get(proxy.port, "http://hang.fixture.net/"))).toBe("HTTP/1.1 502 Bad Gateway");
    } finally {
      await proxy.close();
    }
  });

  test("destino que recusa a conexão dá 502", async () => {
    const h = await harness({ "site.fixture.net": [v4(PUBLIC_V4)] }, { refuse: true });
    expect(status(await get(h.proxy.port, "http://site.fixture.net/"))).toBe("HTTP/1.1 502 Bad Gateway");
    expect(h.events).toContainEqual({ kind: "upstream_failed", reason: "connect" });
  });

  test("acima do limite de conexões dá 503", async () => {
    const h = await harness({}, { maxConnections: 1 });
    const holder = connect({ host: "127.0.0.1", port: h.proxy.port });
    await new Promise((ok) => holder.once("connect", ok));
    // Dá tempo do servidor registrar a primeira conexão.
    await Bun.sleep(50);
    try {
      expect(status(await get(h.proxy.port, "http://site.fixture.net/"))).toBe("HTTP/1.1 503 Service Unavailable");
    } finally {
      holder.destroy();
    }
  });

  test("eventos nunca levam o host", async () => {
    const h = await harness({ "secret-name.fixture.net": [v4("10.0.0.1")] });
    await get(h.proxy.port, "http://secret-name.fixture.net/token=abc");
    expect(JSON.stringify(h.events)).not.toContain("secret-name");
    expect(JSON.stringify(h.events)).not.toContain("token");
  });
});

describe("targetOf", () => {
  test("lê CONNECT com nome, IPv4 e IPv6", () => {
    expect(targetOf("CONNECT", "Example.COM:443")).toEqual({ host: "example.com", port: 443 });
    expect(targetOf("CONNECT", "[2606:4700::1]:443")).toEqual({ host: "2606:4700::1", port: 443 });
    expect(targetOf("CONNECT", "2606:4700::1:443")).toBeNull();
    expect(targetOf("CONNECT", "example.com:0")).toBeNull();
  });
  test("lê HTTP absoluto com porta padrão e caminho", () => {
    expect(targetOf("GET", "http://example.com")).toEqual({ host: "example.com", port: 80, path: "/" });
    expect(targetOf("POST", "http://[::1]:8080/a?b=1")).toEqual({ host: "::1", port: 8080, path: "/a?b=1" });
  });
});
