// Adaptador `WhatsAppGateway` (spec M4-03 §Testes 5; CLAUDE.md: adaptadores e proxy de saída; issue #290).
// WhatsMiau contra um servidor falso pela saída protegida, simulador e leitura dos eventos do webhook.
import { describe, expect, test } from "bun:test";
import { createGuardedFetch, type DnsResolve, type RawFetch } from "../net/guarded-fetch.ts";
import { createFakeWhatsAppGateway } from "./gateway/fake.ts";
import { WhatsAppGatewayError } from "./gateway/types.ts";
import { createWhatsMiauGateway, parseWhatsMiauEvent, whatsmiauUrlFromEnv } from "./gateway/whatsmiau.ts";

const API_KEY = "SENTINELA-CHAVE-WHATSMIAU-9f3a";
const PROVIDER_TEXT = "texto-do-provedor-que-nao-pode-vazar";

const resolve: DnsResolve = async (host) => {
  if (host.startsWith("privado")) return [{ address: "10.0.0.7", family: 4 }];
  if (host.startsWith("tailnet")) return [{ address: "100.101.102.103", family: 4 }];
  if (host.endsWith(".miau.com")) return [{ address: "142.250.79.42", family: 4 }];
  return [];
};

interface Seen {
  method: string;
  path: string;
  apikey: string | null;
  body: unknown;
}

/** Servidor falso do WhatsMiau: responde pelas rotas do contrato Swagger. */
function fakeServer(overrides: Record<string, () => Response> = {}) {
  const seen: Seen[] = [];
  const raw: RawFetch = async (url, init) => {
    const u = new URL(url);
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    seen.push({ method: init.method ?? "GET", path: u.pathname, apikey: headers.get("apikey"), body });
    const key = `${init.method ?? "GET"} ${u.pathname}`;
    const override = overrides[key];
    if (override) return override();
    if (headers.get("apikey") !== API_KEY) return Response.json({ error: PROVIDER_TEXT }, { status: 401 });
    if (key === "POST /v1/instance") return Response.json({ id: body.id }, { status: 201 });
    if (key === "POST /v1/instance/inst-1/connect")
      return Response.json(
        body?.number
          ? { connected: false, pairingCode: "ABCD-1234" }
          : { connected: false, base64: "data:image/png;base64,QRX" },
      );
    if (key === "GET /v1/instance/inst-1/status") return Response.json({ id: "inst-1", state: "open" });
    if (key === "PUT /v1/instance/update/inst-1") return Response.json({ id: "inst-1" }, { status: 201 });
    if (key === "POST /v1/instance/inst-1/logout") return Response.json({ message: "ok" });
    if (key === "DELETE /v1/instance/inst-1") return Response.json({ message: "ok" });
    if (key === "POST /v1/instance/inst-1/message/text")
      return Response.json({
        key: { id: "WAID1", remoteJid: body.number, fromMe: true },
        messageTimestamp: 1765000000,
      });
    if (key === "POST /v1/instance/inst-1/chat/syncMessages") {
      if (body.id !== "OWNED") return Response.json([]);
      return Response.json([
        {
          key: { id: "OWNED", remoteJid: body.number, fromMe: true },
          message: { conversation: "Tess, resume meu dia" },
          messageTimestamp: 1765000000,
        },
      ]);
    }
    return Response.json({ error: PROVIDER_TEXT }, { status: 404 });
  };
  return { seen, raw };
}

function gatewayWith(raw: RawFetch, baseUrl = "https://api.miau.com") {
  return createWhatsMiauGateway({ baseUrl, fetch: createGuardedFetch({ resolve, fetch: raw, maxRedirects: 0 }) });
}

describe("WhatsMiau pela saída protegida", () => {
  test("cria a instância sem marcar como lido, com o webhook e a chave só no cabeçalho", async () => {
    const server = fakeServer();
    const gateway = gatewayWith(server.raw);
    const webhookUrl = "https://bots.exemplo.com:8443/webhooks/whatsapp/TOKEN";
    expect(await gateway.createInstance(API_KEY, { instanceId: "inst-1", webhookUrl })).toEqual({
      instanceId: "inst-1",
    });
    const [create] = server.seen;
    expect(create).toMatchObject({ method: "POST", path: "/v1/instance", apikey: API_KEY });
    expect(create?.body).toMatchObject({
      id: "inst-1",
      readMessages: false,
      syncFullHistory: true,
      webhook: { enabled: true, url: webhookUrl, base64: false },
    });
    expect(JSON.stringify(create?.body)).not.toContain(API_KEY);
  });

  test("conexão por QR e por código, status, webhook, logout e apagar", async () => {
    const server = fakeServer();
    const gateway = gatewayWith(server.raw);
    expect(await gateway.connect(API_KEY, "inst-1")).toEqual({ connected: false, qr: "data:image/png;base64,QRX" });
    expect(await gateway.connect(API_KEY, "inst-1", { phone: "5511999990000" })).toEqual({
      connected: false,
      pairingCode: "ABCD-1234",
    });
    expect(server.seen.at(-1)?.body).toEqual({ number: "5511999990000" });
    expect(await gateway.status(API_KEY, "inst-1")).toBe("connected");
    await gateway.setWebhook(API_KEY, "inst-1", "https://bots.exemplo.com:8443/webhooks/whatsapp/NOVO");
    expect(server.seen.at(-1)).toMatchObject({ method: "PUT", path: "/v1/instance/update/inst-1" });
    await gateway.logout(API_KEY, "inst-1");
    await gateway.deleteInstance(API_KEY, "inst-1");
    expect(server.seen.slice(-2).map((s) => `${s.method} ${s.path}`)).toEqual([
      "POST /v1/instance/inst-1/logout",
      "DELETE /v1/instance/inst-1",
    ]);
  });

  test("envia texto e consulta mensagem: só confirma a que o gateway devolve", async () => {
    const server = fakeServer();
    const gateway = gatewayWith(server.raw);
    const sent = await gateway.sendText(API_KEY, "inst-1", { to: "5511988880000@s.whatsapp.net", text: "oi" });
    expect(sent.id).toBe("WAID1");
    expect(sent.at.getTime()).toBe(1765000000 * 1000);
    const chatJid = "5511999990000@s.whatsapp.net";
    const owned = await gateway.getMessage(API_KEY, "inst-1", { chatJid, id: "OWNED", fromMe: true });
    expect(owned).toMatchObject({ id: "OWNED", fromMe: true, chatJid, text: "Tess, resume meu dia" });
    expect(await gateway.getMessage(API_KEY, "inst-1", { chatJid, id: "FORJADA", fromMe: true })).toBeNull();
  });

  test("falha vira código curto, sem texto do provedor nem a chave", async () => {
    const server = fakeServer({
      "GET /v1/instance/inst-1/status": () => new Response(`${PROVIDER_TEXT} ${API_KEY}`, { status: 500 }),
    });
    const gateway = gatewayWith(server.raw);
    const errors: unknown[] = [];
    await gateway.status(API_KEY, "inst-1").catch((e) => errors.push(e));
    await gateway.status("chave-errada", "inst-2").catch((e) => errors.push(e));
    await gateway.connect(API_KEY, "nao-existe").catch((e) => errors.push(e));
    expect(errors.map((e) => (e as WhatsAppGatewayError).code)).toEqual(["unreachable", "unauthorized", "not_found"]);
    for (const error of errors) {
      expect(error).toBeInstanceOf(WhatsAppGatewayError);
      expect(String((error as Error).message)).not.toContain(PROVIDER_TEXT);
      expect(String((error as Error).message)).not.toContain(API_KEY);
    }
  });

  test("destino privado, da tailnet ou redirecionado é recusado antes de conectar", async () => {
    for (const host of ["https://privado.miau.com", "https://tailnet.miau.com", "https://10.0.0.7"]) {
      const server = fakeServer();
      const error = await gatewayWith(server.raw, host)
        .status(API_KEY, "inst-1")
        .catch((e: unknown) => e);
      expect((error as WhatsAppGatewayError).code).toBe("blocked_target");
      expect(server.seen).toHaveLength(0);
    }
    const redirecting = fakeServer({
      "GET /v1/instance/inst-1/status": () =>
        new Response(null, { status: 302, headers: { location: "https://outro.miau.com/x" } }),
    });
    const error = await gatewayWith(redirecting.raw)
      .status(API_KEY, "inst-1")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WhatsAppGatewayError);
    expect(redirecting.seen).toHaveLength(1);
  });

  test("WHATSMIAU_URL só https público, sem caminho", () => {
    expect(whatsmiauUrlFromEnv(undefined)).toBeUndefined();
    expect(whatsmiauUrlFromEnv(" ")).toBeUndefined();
    expect(whatsmiauUrlFromEnv("https://api.miau.com/")).toBe("https://api.miau.com");
    for (const bad of ["http://api.miau.com", "https://localhost", "https://api.miau.com/v1", "https://10.0.0.1"])
      expect(() => whatsmiauUrlFromEnv(bad)).toThrow();
  });

  test("o adaptador não tem marcar como lido e nunca chama rota de leitura", async () => {
    const server = fakeServer();
    const gateway = gatewayWith(server.raw);
    expect("markRead" in gateway).toBe(false);
    expect("markRead" in createFakeWhatsAppGateway()).toBe(false);
    await gateway.createInstance(API_KEY, { instanceId: "inst-1", webhookUrl: "https://x.miau.com/w" });
    await gateway.connect(API_KEY, "inst-1");
    await gateway.sendText(API_KEY, "inst-1", { to: "5511988880000@s.whatsapp.net", text: "oi" });
    await gateway.getMessage(API_KEY, "inst-1", { chatJid: "5511988880000@s.whatsapp.net", id: "X", fromMe: true });
    expect(server.seen.some((s) => /markMessageAsRead|read-messages/.test(s.path))).toBe(false);
  });
});

describe("eventos do webhook do WhatsMiau", () => {
  test("mensagem recebida, com tipo, texto, remetente e hora; campo apikey ignorado", () => {
    const event = parseWhatsMiauEvent({
      event: "messages.upsert",
      instance: "inst-1",
      apikey: API_KEY,
      data: {
        key: { id: "M1", remoteJid: "5511988880000:3@s.whatsapp.net", fromMe: false },
        pushName: "Contato",
        message: { imageMessage: { caption: "foto" } },
        messageTimestamp: 1765000000,
      },
    });
    expect(event).toEqual({
      kind: "message",
      instanceId: "inst-1",
      message: {
        id: "M1",
        chatJid: "5511988880000@s.whatsapp.net",
        fromMe: false,
        senderJid: "5511988880000@s.whatsapp.net",
        senderName: "Contato",
        kind: "image",
        text: "foto",
        sentAt: new Date(1765000000 * 1000),
      },
    });
    expect(JSON.stringify(event)).not.toContain(API_KEY);
  });

  test("histórico, conexão e eventos ignorados", () => {
    const history = parseWhatsMiauEvent({
      event: "messages.set",
      instance: "inst-1",
      isLatest: true,
      data: [
        { key: { id: "H1", remoteJid: "120363@g.us", fromMe: false, participant: "5511@s.whatsapp.net" } },
        { key: { id: "H2", remoteJid: "status@broadcast" } },
        { key: { id: "H3", remoteJid: "5511@s.whatsapp.net" }, message: { reactionMessage: {} } },
      ],
    });
    expect(history).toMatchObject({ kind: "history", done: true, messages: [{ id: "H1", kind: "other" }] });
    expect(
      parseWhatsMiauEvent({
        event: "connection.update",
        instance: "i",
        data: { state: "open", wuid: "55:2@s.whatsapp.net" },
      }),
    ).toEqual({ kind: "connection", instanceId: "i", state: "connected", ownerJid: "55@s.whatsapp.net" });
    expect(
      parseWhatsMiauEvent({ event: "connection.update", instance: "i", data: { state: "close", statusReason: 401 } }),
    ).toMatchObject({ state: "logged_out" });
    expect(parseWhatsMiauEvent({ event: "connection.update", instance: "i", data: { state: "close" } })).toMatchObject({
      state: "connecting",
    });
    expect(parseWhatsMiauEvent({ event: "call", instance: "i", data: {} })).toBeNull();
    expect(parseWhatsMiauEvent({ event: "messages.upsert", data: {} })).toBeNull();
    expect(parseWhatsMiauEvent("lixo")).toBeNull();
  });
});

describe("simulador", () => {
  test("instância, QR, código, status, logout, envio e consulta de mensagem", async () => {
    const fake = createFakeWhatsAppGateway({ apiKey: API_KEY });
    await fake.createInstance(API_KEY, { instanceId: "a", webhookUrl: "https://x/w" });
    expect((await fake.connect(API_KEY, "a")).qr).toContain(fake.qrPrefix);
    expect((await fake.connect(API_KEY, "a", { phone: "5511999990000" })).pairingCode).toMatch(/^PAR\d{5}$/);
    expect(await fake.status(API_KEY, "a")).toBe("pending_qr");
    await expect(fake.sendText(API_KEY, "a", { to: "x@s.whatsapp.net", text: "oi" })).rejects.toThrow("conflict");
    fake.pair("a");
    expect(await fake.connect(API_KEY, "a")).toEqual({ connected: true });
    const sent = await fake.sendText(API_KEY, "a", { to: "x@s.whatsapp.net", text: "oi" });
    expect(
      await fake.getMessage(API_KEY, "a", { chatJid: "x@s.whatsapp.net", id: sent.id, fromMe: true }),
    ).toMatchObject({ text: "oi" });
    expect(await fake.getMessage(API_KEY, "a", { chatJid: "y@s.whatsapp.net", id: sent.id, fromMe: true })).toBeNull();
    await fake.logout(API_KEY, "a");
    expect(await fake.status(API_KEY, "a")).toBe("logged_out");
    await expect(fake.status("outra", "a")).rejects.toThrow("unauthorized");
    fake.failNext = "unreachable";
    await expect(fake.status(API_KEY, "a")).rejects.toThrow("unreachable");
    expect(fake.calls.map((c) => c.op)).not.toContain("read");
    expect(
      fake.parseEvent(fake.payload.message("a", { id: "Z", chatJid: "x@s.whatsapp.net", text: "t" })),
    ).toMatchObject({ kind: "message", message: { id: "Z", text: "t" } });
  });
});
