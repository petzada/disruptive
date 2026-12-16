import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { connect } from "node:net";
import {
  createGate,
  GATE_HEADER,
  GATE_HEADER_VALUE,
  oauthMetadataReceiver,
  parseTarget,
  rawTargetOf,
  startGate,
  type WebhookContext,
  type WebhookReceiver,
  WHATSAPP_MAX_BODY_BYTES,
  whatsappReceiver,
} from "./gate.ts";

const ORIGIN = "https://vps.example.ts.net:8443";

// Caminhos da aplicação que o ingresso público nunca pode servir, também em formas codificadas.
const PRIVATE_TARGETS = [
  "/",
  "/index.html",
  "/assets/index.js",
  "/manifest.webmanifest",
  "/sw.js",
  "/healthz",
  "/api/v1/bots",
  "/api/v1/session",
  "/api/v1/events",
  "/api/machines/connect",
  "/webhooks",
  "/webhooks/",
  "/webhooks/../healthz",
  "/webhooks/./api/v1/bots",
  "/webhooks/%2e%2e/healthz",
  "/webhooks/..%2Fapi%2Fv1%2Fbots",
  "/webhooks%2F..%2Fhealthz",
  "/%2e%2e/api/v1/bots",
  "/%61pi/v1/bots",
  "/%68ealthz",
  "/webhooks/github/..%2F..%2Fapi%2Fv1%2Fevents",
  "/webhooks/github/%2e%2e/%2e%2e/healthz",
  "/webhooks\\..\\healthz",
  "//api/v1/bots",
  "/webhooks//github",
  "/webhooks/github;/../../healthz",
  "/webhooks/github?next=/api/v1/bots",
  "/WEBHOOKS/github",
  "/webhooks/github%00",
  "/webhooks/gíthub",
];

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

function request(target: string, init: RequestInit = {}): Request {
  return new Request(`${ORIGIN}${target}`, init);
}

function signedReceiver(calls: WebhookContext[]): WebhookReceiver {
  return {
    provider: "github",
    verify: (context) => context.headers.get("x-test-signature") === "ok",
    handle: (context) => {
      calls.push(context);
      return new Response(null, { status: 204 });
    },
  };
}

describe("gate: parseTarget", () => {
  test("aceita só /webhooks/<provedor>[/segmentos] em forma canônica", () => {
    expect(parseTarget("/webhooks/github")).toEqual({ kind: "ok", provider: "github", rest: [] });
    expect(parseTarget("/webhooks/whatsapp/abc_DEF-123")).toEqual({
      kind: "ok",
      provider: "whatsapp",
      rest: ["abc_DEF-123"],
    });
  });

  test("fora de /webhooks é rota desconhecida", () => {
    for (const target of ["/", "/healthz", "/api/v1/bots", "/index.html"]) {
      expect(parseTarget(target).kind).toBe("outside");
    }
  });

  test("codificação, pontos, barras repetidas, consulta e caracteres estranhos são ambíguos", () => {
    for (const target of [
      "",
      "webhooks/github",
      "/webhooks/../healthz",
      "/webhooks/github/.",
      "/webhooks/%2e%2e",
      "/webhooks/github%2Fx",
      "/webhooks\\github",
      "//webhooks/github",
      "/webhooks/github/",
      "/webhooks/github?x=1",
      "/webhooks/github#x",
      "/webhooks/github;x",
      "/webhooks/GitHub",
      "/webhooks/-github",
      "/webhooks/github/a/b/c/d/e",
      `/webhooks/github/${"a".repeat(600)}`,
      "/webhooks/gíthub",
    ]) {
      expect(parseTarget(target).kind).toBe("ambiguous");
    }
  });

  test("rawTargetOf não normaliza o caminho", () => {
    expect(rawTargetOf("http://h:1/webhooks/../healthz")).toBe("/webhooks/../healthz");
    expect(rawTargetOf("http://h:1/%2e%2e/x?y=1")).toBe("/%2e%2e/x?y=1");
    expect(rawTargetOf("http://h:1")).toBe("/");
  });
});

describe("gate: sem receptores", () => {
  let fetchSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    fetchSpy = spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });

  test("responde 404 a UI, API, WS e saúde, em qualquer método e com caminhos codificados", async () => {
    const gate = createGate();
    for (const target of [...PRIVATE_TARGETS, "/webhooks/github", "/webhooks/whatsapp/token"]) {
      for (const method of METHODS) {
        const response = await gate(request(target, { method }));
        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get(GATE_HEADER)).toBe(GATE_HEADER_VALUE);
      }
      const upgrade = await gate(
        request("/api/v1/events", { headers: { upgrade: "websocket", connection: "upgrade" } }),
      );
      expect(upgrade.status).toBe(404);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("gate: com receptor", () => {
  const calls: WebhookContext[] = [];
  const gate = createGate({ receivers: [signedReceiver(calls)], maxBodyBytes: 64 });
  beforeEach(() => {
    calls.length = 0;
  });

  test("POST assinado chega ao receptor com o corpo bruto", async () => {
    const response = await gate(
      request("/webhooks/github", { method: "POST", headers: { "x-test-signature": "ok" }, body: "{}" }),
    );
    expect(response.status).toBe(204);
    expect(calls).toHaveLength(1);
    expect(new TextDecoder().decode(calls[0]?.body)).toBe("{}");
  });

  test("sem validação do provedor responde 401 e não trata", async () => {
    const response = await gate(request("/webhooks/github", { method: "POST", body: "{}" }));
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test("rotas privadas e caminhos ambíguos nunca chegam ao receptor", async () => {
    for (const target of PRIVATE_TARGETS) {
      const response = await gate(request(target, { method: "POST", headers: { "x-test-signature": "ok" } }));
      expect([400, 404]).toContain(response.status);
    }
    expect(calls).toHaveLength(0);
  });

  test("provedor desconhecido ou segmentos a mais dão 404; método errado dá 405", async () => {
    const headers = { "x-test-signature": "ok" };
    expect((await gate(request("/webhooks/stripe", { method: "POST", headers }))).status).toBe(404);
    expect((await gate(request("/webhooks/github/extra", { method: "POST", headers }))).status).toBe(404);
    const get = await gate(request("/webhooks/github", { headers }));
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    expect(calls).toHaveLength(0);
  });

  test("troca de protocolo é recusada", async () => {
    const response = await gate(
      request("/webhooks/github", { method: "POST", headers: { upgrade: "websocket", "x-test-signature": "ok" } }),
    );
    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("corpo acima do limite dá 413 antes da validação", async () => {
    const response = await gate(
      request("/webhooks/github", { method: "POST", headers: { "x-test-signature": "ok" }, body: "x".repeat(65) }),
    );
    expect(response.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  test("erro no receptor vira 500 sem detalhes", async () => {
    const failing = createGate({
      receivers: [
        {
          provider: "boom",
          verify: () => {
            throw new Error("segredo-interno");
          },
          handle: () => new Response("nunca"),
        },
      ],
    });
    const response = await failing(request("/webhooks/boom", { method: "POST" }));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("segredo");
  });

  test("recusa provedor inválido ou repetido na configuração", () => {
    const receiver = signedReceiver([]);
    expect(() => createGate({ receivers: [{ ...receiver, provider: "../api" }] })).toThrow("provedor inválido");
    expect(() => createGate({ receivers: [receiver, receiver] })).toThrow("provedor repetido");
  });
});

// Requisições cruas por TCP, sem passar pelo fetch, que normalizaria o caminho antes de enviar.
function rawRequest(port: number, head: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let data = "";
    socket.setTimeout(3000, () => socket.destroy(new Error("timeout")));
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.includes("\r\n\r\n")) socket.end();
    });
    socket.on("end", () => resolve(data));
    socket.on("close", () => resolve(data));
    socket.on("error", reject);
    socket.write(head);
  });
}

function statusOf(response: string): number {
  return Number(/^HTTP\/1\.[01] (\d{3})/.exec(response)?.[1] ?? "0");
}

describe("gate: servidor real em 127.0.0.1", () => {
  const calls: WebhookContext[] = [];
  let empty: ReturnType<typeof startGate>;
  let withReceiver: ReturnType<typeof startGate>;

  beforeAll(() => {
    empty = startGate({ port: 0 });
    withReceiver = startGate({ port: 0, receivers: [signedReceiver(calls)] });
  });
  afterAll(() => {
    empty.stop(true);
    withReceiver.stop(true);
  });

  test("escuta só no loopback e recusa outro endereço", () => {
    expect(empty.hostname).toBe("127.0.0.1");
    for (const hostname of ["0.0.0.0", "::", "localhost", "10.0.0.5"]) {
      expect(() => startGate({ hostname, port: 0 })).toThrow("loopback");
    }
  });

  test("alvos crus nunca servem UI, API, WS ou saúde", async () => {
    const targets = PRIVATE_TARGETS.filter((target) => !/[^\x21-\x7e]/.test(target));
    for (const server of [empty, withReceiver]) {
      const port = server.port ?? 0;
      for (const target of targets) {
        for (const method of ["GET", "POST"]) {
          const head =
            `${method} ${target} HTTP/1.1\r\nHost: vps.example.ts.net\r\nx-test-signature: ok\r\n` +
            "Content-Length: 0\r\nConnection: close\r\n\r\n";
          const status = statusOf(await rawRequest(port, head));
          expect(status === 400 || status === 404).toBe(true);
        }
      }
      const ws =
        "GET /api/v1/events HTTP/1.1\r\nHost: vps.example.ts.net\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";
      expect([400, 404]).toContain(statusOf(await rawRequest(port, ws)));
    }
    expect(calls).toHaveLength(0);
  });

  test("receptor registrado ainda recebe o caminho canônico", async () => {
    const head =
      "POST /webhooks/github HTTP/1.1\r\nHost: vps.example.ts.net\r\nx-test-signature: ok\r\n" +
      "Content-Length: 2\r\nConnection: close\r\n\r\n{}";
    expect(statusOf(await rawRequest(withReceiver.port ?? 0, head))).toBe(204);
    expect(calls).toHaveLength(1);
  });
});

describe("gate: documento CIMD dos conectores (#283)", () => {
  let fetchSpy: ReturnType<typeof spyOn>;
  const gate = createGate({ receivers: [oauthMetadataReceiver()] });
  const document = { client_id: `${ORIGIN}/webhooks/oauth/client-metadata.json`, redirect_uris: [] };
  beforeEach(() => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json(document, { headers: { "set-cookie": "x=1" } })) as unknown as typeof fetch);
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });

  test("GET serve o documento do listener, sem repassar cabeçalhos de nenhum dos lados", async () => {
    const response = await gate(
      request("/webhooks/oauth/client-metadata.json", { headers: { authorization: "Bearer x", cookie: "y=1" } }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(document);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("content-type")).toBe("application/json");
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit & { unix?: string }];
    expect(url).toBe("http://localhost/webhooks/oauth/client-metadata.json");
    expect(init.unix).toBe("/run/webhooks/listener.sock");
    expect(init.headers).toBeUndefined();
  });

  test("POST, outro arquivo ou corpo não chegam ao listener", async () => {
    const post = await gate(request("/webhooks/oauth/client-metadata.json", { method: "POST", body: "{}" }));
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
    expect((await gate(request("/webhooks/oauth/outro.json"))).status).toBe(401);
    expect((await gate(request("/webhooks/oauth"))).status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("gate: webhook do WhatsApp (#290)", () => {
  let fetchSpy: ReturnType<typeof spyOn>;
  const gate = createGate({ receivers: [whatsappReceiver()], maxBodyBytes: WHATSAPP_MAX_BODY_BYTES });
  const token = `${"A".repeat(20)}${"b_-".repeat(7)}12`;
  beforeEach(() => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      (async () => new Response(null, { status: 202, headers: { "set-cookie": "x=1" } })) as unknown as typeof fetch,
    );
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });

  test("repassa só o corpo e o IP ao listener, com o token no caminho", async () => {
    const response = await gate(
      request(`/webhooks/whatsapp/${token}`, {
        method: "POST",
        body: '{"event":"messages.upsert"}',
        headers: { authorization: "Bearer x", cookie: "y=1", "x-forwarded-for": "203.0.113.5" },
      }),
    );
    expect(response.status).toBe(202);
    expect(response.headers.get("set-cookie")).toBeNull();
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit & { unix?: string }];
    expect(url).toBe(`http://localhost/webhooks/whatsapp/${token}`);
    expect(init.unix).toBe("/run/webhooks/listener.sock");
    const headers = new Headers(init.headers);
    expect([...headers.keys()].sort()).toEqual(["content-type", "x-gate-ip"]);
    expect(headers.get("x-gate-ip")).toBe("203.0.113.5");
  });

  test("token malformado recebe o mesmo 404 de um desconhecido, sem chegar ao listener", async () => {
    for (const path of ["/webhooks/whatsapp/curto", `/webhooks/whatsapp/${token}x`]) {
      const response = await gate(request(path, { method: "POST", body: "{}" }));
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    }
    expect((await gate(request(`/webhooks/whatsapp/${token}`))).status).toBe(405);
    expect((await gate(request("/webhooks/whatsapp", { method: "POST", body: "{}" }))).status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("corpo acima de 256 KB: 413", async () => {
    const body = "x".repeat(WHATSAPP_MAX_BODY_BYTES + 1);
    expect((await gate(request(`/webhooks/whatsapp/${token}`, { method: "POST", body }))).status).toBe(413);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("gate: tipos", () => {
  test("deploy/ingress passa no tsc estrito", () => {
    const result = Bun.spawnSync(
      [process.execPath, require.resolve("typescript/bin/tsc"), "-p", `${import.meta.dir}/tsconfig.json`],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(result.stdout.toString() + result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  }, 60_000);
});
