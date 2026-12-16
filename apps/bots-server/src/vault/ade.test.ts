import { afterAll, beforeAll, expect, test } from "bun:test";
import { createApp } from "../app.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { revokeDevice } from "../devices/store.ts";
import { captureLogs, login, makeDeviceApp, ORIGIN, pairDevice, setupDatabase } from "../testing/devices.ts";
import type { VaultSocket } from "./client.ts";
import { ADE_LEASE_TTL_MS } from "./resolve.ts";

const sentinel = `sentinela-${crypto.randomUUID()}`;
const envelopes = new Map<string, string>();
let broken = false;
const socket: VaultSocket = async (op, id, type, data) => {
  if (broken) throw new Error(`socket failed ${sentinel}`);
  if (op === "seal") {
    const envelope = crypto.randomUUID();
    envelopes.set(id + type + envelope, data);
    return envelope;
  }
  const value = envelopes.get(id + type + data);
  if (!value) throw new Error(`aad ${sentinel}`);
  return value;
};

let client: SqlClient;
let app: ReturnType<typeof createApp>;
let workspace: string;
let desktopA: { deviceId: string; token: string };
let desktopB: { deviceId: string; token: string };
let revokedDesktop: { deviceId: string; token: string };
let pwa: { deviceId: string; token: string };
const fixedNow = Date.UTC(2026, 11, 15, 12, 0, 0);

beforeAll(async () => {
  ({ client } = await setupDatabase());
  const devices = makeDeviceApp(client).app;
  const cookie = await login(devices);
  desktopA = await pairDevice(devices, cookie, "PC Principal", "desktop");
  desktopB = await pairDevice(devices, cookie, "PC Secundário", "desktop");
  revokedDesktop = await pairDevice(devices, cookie, "PC Revogado", "desktop");
  pwa = await pairDevice(devices, cookie, "Celular PWA", "pwa");
  const [row] = await client.query<{ workspace_id: string }>("SELECT workspace_id FROM project WHERE personal");
  if (!row) throw new Error("project");
  workspace = row.workspace_id;
  await revokeDevice(client, workspace, revokedDesktop.deviceId);
  app = createApp({
    isReady: async () => true,
    vault: { client, socket, webOrigin: ORIGIN, now: () => fixedNow },
  });
}, 60_000);

afterAll(async () => client.close());

async function createSecret(access: unknown, type = "github_token", name = "GitHub Master", value = sentinel) {
  const res = await app.request("/api/v1/secrets", {
    method: "POST",
    headers: {
      authorization: `Bearer ${desktopA.token}`,
      "content-type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: JSON.stringify({ name, type, access, value }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

function lease(id: string, token?: string, extraHeaders?: Record<string, string>) {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  return app.request(`/api/v1/ade/secrets/${id}/lease`, { method: "POST", headers });
}

function postUses(body: unknown, token?: string, extraHeaders?: Record<string, string>) {
  const headers: Record<string, string> = { "content-type": "application/json", ...(extraHeaders ?? {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  return app.request("/api/v1/ade/uses", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

test("lease só para dispositivo desktop pareado com concessão ADE, com expiresAt de 7 dias", async () => {
  const secretId = await createSecret({ ade: true }, "github_token", "GitHub Master");

  const ok = await lease(secretId, desktopA.token);
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("no-store");
  expect(ok.headers.get("location")).toBeNull();
  expect(await ok.json()).toEqual({
    value: sentinel,
    version: 1,
    expiresAt: new Date(fixedNow + ADE_LEASE_TTL_MS).toISOString(),
  });

  // PWA é recusado (403)
  expect((await lease(secretId, pwa.token)).status).toBe(403);
  // Dispositivo revogado é recusado (401)
  expect((await lease(secretId, revokedDesktop.token)).status).toBe(401);
  // Sem token é recusado (401)
  expect((await lease(secretId)).status).toBe(401);
  // Pedido vindo de navegador/webview (com Origin) é recusado (403)
  expect((await lease(secretId, desktopA.token, { origin: ORIGIN })).status).toBe(403);
  // Segredo inexistente -> 404
  expect((await lease(crypto.randomUUID(), desktopA.token)).status).toBe(404);
  // ID inválido -> 400
  expect((await lease("nao-uuid", desktopA.token)).status).toBe(400);
});

test("lease negado quando não há concessão ADE ou após revogação do segredo", async () => {
  const botsOnly = await createSecret({ allBots: true }, "api_key", "Só bots");
  const resDenied = await lease(botsOnly, desktopA.token);
  expect(resDenied.status).toBe(403);
  expect(await resDenied.text()).not.toContain(sentinel);

  const adeSecret = await createSecret({ ade: true }, "api_key", "Para revogar");
  expect((await lease(adeSecret, desktopA.token)).status).toBe(200);

  const del = await app.request(`/api/v1/secrets/${adeSecret}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${desktopA.token}`, "Idempotency-Key": crypto.randomUUID() },
  });
  expect(del.status).toBe(204);

  const afterRevoke = await lease(adeSecret, desktopA.token);
  expect(afterRevoke.status).toBe(404);
  expect(await afterRevoke.text()).not.toContain(sentinel);
});

test("sincronização de usos offline com deduplicação por dispositivo e auditoria encadeada sem valor", async () => {
  const secretId = await createSecret({ ade: true }, "github_token", "GitHub Offline");
  const useId1 = crypto.randomUUID();
  const useId2 = crypto.randomUUID();
  const usedAt = "2026-12-15T10:30:00.000Z";

  for (const bad of [
    { secretId: crypto.randomUUID(), purpose: "github_master" },
    { secretId, purpose: "environment" },
    { secretId, purpose: sentinel },
  ]) {
    const result = await postUses(
      {
        items: [
          { id: useId1, secretId, purpose: "github_master", usedAt },
          { id: useId2, usedAt, ...bad },
        ],
      },
      desktopA.token,
    );
    expect(result.status).toBe(400);
    expect(await result.text()).not.toContain(sentinel);
  }

  const first = await postUses(
    {
      items: [
        { id: useId1, secretId, purpose: "github_master", usedAt },
        { id: useId2, secretId, purpose: "github_master", usedAt },
      ],
    },
    desktopA.token,
  );
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ accepted: 2, deduplicated: 0 });

  // Repetição no mesmo dispositivo deduplica sem gravar auditoria duplicada
  const repeat = await postUses(
    {
      items: [
        { id: useId1, secretId, purpose: "github_master", usedAt },
        { id: useId2, secretId, purpose: "github_master", usedAt },
      ],
    },
    desktopA.token,
  );
  expect(repeat.status).toBe(200);
  expect(await repeat.json()).toEqual({ accepted: 0, deduplicated: 2 });

  // Outro dispositivo desktop com o mesmo id é deduplicado por dispositivo (aceito)
  const otherDesktop = await postUses(
    {
      items: [{ id: useId1, secretId, purpose: "github_master", usedAt }],
    },
    desktopB.token,
  );
  expect(otherDesktop.status).toBe(200);
  expect(await otherDesktop.json()).toEqual({ accepted: 1, deduplicated: 0 });

  // PWA, revogado, com Origin e payload inválido são recusados
  expect((await postUses({ items: [] }, pwa.token)).status).toBe(403);
  expect((await postUses({ items: [] }, revokedDesktop.token)).status).toBe(401);
  expect((await postUses({ items: [] }, desktopA.token, { origin: ORIGIN })).status).toBe(403);
  expect(
    (await postUses({ items: [{ id: "bad", secretId, purpose: "github_master", usedAt }] }, desktopA.token)).status,
  ).toBe(400);
  expect((await postUses({ items: [], extra: true }, desktopA.token)).status).toBe(400);

  const auditRows = await client.query<{ action: string; actor_id: string }>(
    "SELECT action, actor_id FROM audit_log WHERE target=$1 AND action='vault.ade_use' ORDER BY seq",
    [`secret:${secretId}`],
  );
  expect(auditRows).toHaveLength(3);
  expect(auditRows.filter((r) => r.actor_id === desktopA.deviceId)).toHaveLength(2);
  expect(auditRows.filter((r) => r.actor_id === desktopB.deviceId)).toHaveLength(1);
  expect((await verifyAuditChain(client, workspace)).ok).toBe(true);
});

test("segredo sentinela não vaza em erros, logs, auditoria nem usos offline", async () => {
  const logs = captureLogs();
  try {
    const id = await createSecret({ ade: true }, "github_token", "Sentinela ADE", sentinel);
    broken = true;
    const failed = await lease(id, desktopA.token);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain(sentinel);
    for (const table of ["audit_log", "vault_ade_use", "vault_secret"]) {
      expect(JSON.stringify(await client.query(`SELECT * FROM ${table}`))).not.toContain(sentinel);
    }
    expect(logs.lines.join(" ")).not.toContain(sentinel);
  } finally {
    broken = false;
    logs.restore();
  }
});
