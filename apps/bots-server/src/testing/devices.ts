import { spyOn } from "bun:test";
import { createApp } from "../app.ts";
import { bootstrapOwner } from "../auth/bootstrap.ts";
import { AttemptLimiter } from "../auth/limiter.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { PairingCodeHasher } from "../devices/pairing.ts";
import type { DeviceDeps } from "../devices/routes.ts";
import { RealtimeHub } from "../events/hub.ts";
import { testHasher } from "./hasher.ts";
import { createPgliteClient } from "./pglite.ts";

// Valores sintéticos: domínio .test e endereços de documentação (RFC 5737).
export const ORIGIN = "https://bots.exemplo.test";
export const EVIL_ORIGIN = "https://outro.exemplo.test";
export const EMAIL = "dono@exemplo.test";
export const PASSWORD = "senha-sintetica-1";
export const SOURCE_IP = "192.0.2.10";

export async function setupDatabase(): Promise<{ client: SqlClient; memberId: string }> {
  const { client } = await createPgliteClient();
  await migrate(client);
  const result = await bootstrapOwner(client, { email: EMAIL, password: PASSWORD }, testHasher);
  if (result.status !== "created") throw new Error("bootstrap");
  return { client, memberId: result.memberId };
}

/** Limpa o que os testes de dispositivos criam, mantendo o dono. */
export async function resetDevices(client: SqlClient): Promise<void> {
  await client.exec(`
    DELETE FROM event_ticket;
    DELETE FROM pairing_challenge;
    DELETE FROM device;
    DELETE FROM web_session;
    DELETE FROM workspace_event;
    DELETE FROM workspace_event_seq;
  `);
}

export function makeDeviceApp(client: SqlClient, overrides: Partial<DeviceDeps> = {}) {
  const hub = overrides.hub ?? new RealtimeHub();
  const limiter = overrides.limiter ?? new AttemptLimiter();
  const devices: DeviceDeps = {
    client,
    hub,
    webOrigin: ORIGIN,
    limiter,
    codeHasher: new PairingCodeHasher(),
    ...overrides,
  };
  const app = createApp({
    isReady: async () => true,
    auth: { client, hasher: testHasher, webOrigin: ORIGIN, limiter },
    devices,
  });
  return { app, hub, devices };
}

export type TestApp = ReturnType<typeof makeDeviceApp>["app"];

export interface CallInit {
  origin?: string | null;
  cookie?: string;
  bearer?: string;
  authorization?: string;
  body?: unknown;
  ip?: string | undefined;
}

export function call(app: TestApp, method: string, path: string, init: CallInit = {}): Promise<Response> {
  const headers = new Headers();
  if (init.origin !== null && init.origin !== undefined) headers.set("origin", init.origin);
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.bearer) headers.set("authorization", `Bearer ${init.bearer}`);
  if (init.authorization) headers.set("authorization", init.authorization);
  let body: string | undefined;
  if (init.body !== undefined) {
    body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
    headers.set("content-type", "application/json");
  }
  return Promise.resolve(
    app.fetch(new Request(`http://interno${path}`, { method, headers, body }), {
      remoteAddress: init.ip ?? SOURCE_IP,
    }),
  );
}

/** Login do dono pela web; retorna o par `nome=valor` do cookie. */
export async function login(app: TestApp): Promise<string> {
  const res = await call(app, "POST", "/api/v1/session", {
    origin: ORIGIN,
    body: { email: EMAIL, password: PASSWORD },
  });
  if (res.status !== 201) throw new Error(`login ${res.status}`);
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("cookie");
  return cookie;
}

export async function issuePairing(app: TestApp, cookie: string): Promise<{ code: string; expiresAt: string }> {
  const res = await call(app, "POST", "/api/v1/pairings", { origin: ORIGIN, cookie });
  if (res.status !== 201) throw new Error(`pairing ${res.status}`);
  return (await res.json()) as { code: string; expiresAt: string };
}

export function claim(app: TestApp, code: string, extra: Partial<CallInit> & { label?: string; kind?: string } = {}) {
  return call(app, "POST", "/api/v1/devices", {
    origin: extra.origin === undefined ? null : extra.origin,
    ip: extra.ip,
    body: { code, label: extra.label ?? "Notebook de teste", kind: extra.kind ?? "desktop" },
  });
}

/** Pareia um dispositivo novo; retorna id e token. */
export async function pairDevice(
  app: TestApp,
  cookie: string,
  label = "Notebook de teste",
  kind: "desktop" | "pwa" = "desktop",
): Promise<{ deviceId: string; token: string }> {
  const { code } = await issuePairing(app, cookie);
  const res = await claim(app, code, { label, kind });
  if (res.status !== 201) throw new Error(`claim ${res.status}`);
  return (await res.json()) as { deviceId: string; token: string };
}

/** Captura o que o servidor escreve no console durante o teste. */
export function captureLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const capture = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  const spies = [
    spyOn(console, "log").mockImplementation(capture),
    spyOn(console, "error").mockImplementation(capture),
  ];
  return {
    lines,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}
