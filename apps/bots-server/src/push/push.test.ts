import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { createApp } from "../app.ts";
import { createApprovalService } from "../approvals/service.ts";
import { hashToken, newSessionToken } from "../auth/session.ts";
import { TurnBridge } from "../bots/bridge.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { revokeDevice } from "../devices/store.ts";
import { RealtimeHub } from "../events/hub.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { createToolGateway } from "../tools/gateway.ts";
import { decryptWebPushPayload, encodeBase64Url, generateVapidKeyPair, verifyVapidJwt } from "./crypto.ts";
import { createPushService, type PushRequestInit } from "./service.ts";
import { listActivePushSubscriptions } from "./store.ts";

const ORIGIN = "https://bots.tailnet.ts.net";
const PUBLIC_ENDPOINT = "https://fcm.googleapis.com/fcm/send/device-sub-1";

function makeClientKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = encodeBase64Url(randomBytes(16));
  return {
    privateKey: ecdh.getPrivateKey(),
    p256dh: encodeBase64Url(ecdh.getPublicKey()),
    auth,
  };
}

describe("Web Push por dispositivo (#184)", () => {
  let client: SqlClient;
  let workspaceId: string;
  let memberId: string;
  let projectId: string;
  let botId: string;
  let conversationId: string;
  let deviceA: { id: string; token: string };
  let deviceB: { id: string; token: string };
  const vapid = generateVapidKeyPair();

  beforeAll(async () => {
    ({ client } = await createPgliteClient());
    await migrate(client);
    const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('ws') RETURNING id");
    workspaceId = ws?.id ?? "";
    const [m] = await client.query<{ id: string }>(
      "INSERT INTO member (workspace_id, email, role) VALUES ($1, 'dono@exemplo.org', 'owner') RETURNING id",
      [workspaceId],
    );
    memberId = m?.id ?? "";
    const [proj] = await client.query<{ id: string }>(
      "INSERT INTO project (workspace_id, name, personal) VALUES ($1, 'Pessoal', true) RETURNING id",
      [workspaceId],
    );
    projectId = proj?.id ?? "";
    const [b] = await client.query<{ id: string }>(
      `INSERT INTO bot (workspace_id, name, face, brain, status)
       VALUES ($1, 'Tess', '{"color":"violet","accessory":"none"}'::jsonb, '{"kind":"claude","model":"sonnet"}'::jsonb, 'idle')
       RETURNING id`,
      [workspaceId],
    );
    botId = b?.id ?? "";
    await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
      workspaceId,
      botId,
      projectId,
    ]);
    const [conv] = await client.query<{ id: string }>(
      "INSERT INTO conversation (workspace_id, bot_id, project_id) VALUES ($1, $2, $3) RETURNING id",
      [workspaceId, botId, projectId],
    );
    conversationId = conv?.id ?? "";
  }, 60_000);

  beforeEach(async () => {
    await client.query("DELETE FROM push_delivery");
    await client.query("DELETE FROM push_subscription");
    await client.query("DELETE FROM device");

    const createDev = async (label: string) => {
      const token = newSessionToken();
      const [row] = await client.query<{ id: string }>(
        "INSERT INTO device (workspace_id, member_id, label, kind, token_hash) VALUES ($1, $2, $3, 'pwa', $4) RETURNING id",
        [workspaceId, memberId, label, hashToken(token)],
      );
      return { id: row?.id.toLowerCase() ?? "", token };
    };
    deviceA = await createDev("Celular A");
    deviceB = await createDev("Celular B");
  });

  afterAll(async () => {
    await client.close();
  });

  const publicResolve = async () => [{ address: "142.250.79.42", family: 4 }];

  test("chave pública autenticada, registro, isolamento entre dispositivos e destino privado recusado", async () => {
    const push = createPushService({
      client,
      vapidKeyPair: vapid.keyPair,
      subject: ORIGIN,
      resolve: publicResolve,
      send: async () => ({ status: 201 }),
    });
    const app = createApp({
      isReady: async () => true,
      push: { client, webOrigin: ORIGIN, push, resolve: publicResolve },
    });

    // Sem autenticação falha com 401.
    expect((await app.request("/api/v1/push/key")).status).toBe(401);

    // Chave pública entregue só para dispositivo autenticado, nunca a privada.
    const keyRes = await app.request("/api/v1/push/key", {
      headers: { Authorization: `Bearer ${deviceA.token}`, Origin: ORIGIN },
    });
    expect(keyRes.status).toBe(200);
    const keyJson = (await keyRes.json()) as Record<string, unknown>;
    expect(keyJson).toEqual({ publicKey: vapid.keyPair.publicKey });
    expect(JSON.stringify(keyJson)).not.toContain(vapid.privateKeyBase64Url);

    const keys = makeClientKeys();

    // Destino privado recusado no registro.
    for (const privateEndpoint of [
      "https://127.0.0.1/push",
      "https://192.168.1.50/push",
      "https://169.254.169.254/push",
      "https://localhost/push",
      "https://interno.local/push",
    ]) {
      const badRes = await app.request("/api/v1/push/subscriptions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deviceA.token}`,
          Origin: ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ endpoint: privateEndpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }),
      });
      expect(badRes.status, privateEndpoint).toBe(400);
    }

    // Registro válido.
    const createRes = await app.request("/api/v1/push/subscriptions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deviceA.token}`,
        Origin: ORIGIN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ endpoint: PUBLIC_ENDPOINT, keys: { p256dh: keys.p256dh, auth: keys.auth } }),
    });
    expect(createRes.status).toBe(201);
    const { id } = (await createRes.json()) as { id: string };
    expect(id).toBeTruthy();

    // Dispositivo B não pode remover a assinatura do dispositivo A.
    const crossDelete = await app.request(`/api/v1/push/subscriptions/${id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${deviceB.token}`, Origin: ORIGIN },
    });
    expect(crossDelete.status).toBe(404);

    // Dispositivo A remove a própria assinatura.
    const ownDelete = await app.request(`/api/v1/push/subscriptions/${id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${deviceA.token}`, Origin: ORIGIN },
    });
    expect(ownDelete.status).toBe(204);
    expect(await listActivePushSubscriptions(client, workspaceId)).toHaveLength(0);
  });

  test("dedupe por evento, destino privado recusado no envio e remoção em 404 e 410", async () => {
    const keysA = makeClientKeys();
    const keysB = makeClientKeys();
    const sent: Array<{ endpoint: string; init: PushRequestInit }> = [];
    let statusByEndpoint: Record<string, number> = {
      [PUBLIC_ENDPOINT]: 201,
      "https://updates.push.services.mozilla.com/wpush/v2/sub-410": 410,
      "https://updates.push.services.mozilla.com/wpush/v2/sub-404": 404,
    };

    const push = createPushService({
      client,
      vapidKeyPair: vapid.keyPair,
      subject: ORIGIN,
      resolve: async (host) => {
        if (host === "rebound.vendor.org") return [{ address: "10.0.0.42", family: 4 }];
        return [{ address: "142.250.79.42", family: 4 }];
      },
      send: async (endpoint, init) => {
        sent.push({ endpoint, init });
        return { status: statusByEndpoint[endpoint] ?? 201 };
      },
    });

    // Insere assinaturas: pública ok, 410, 404 e uma cujo DNS virou privado depois do cadastro.
    await client.query(
      `INSERT INTO push_subscription (workspace_id, device_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4, $5),
              ($1, $2, $6, $7, $8),
              ($1, $9, $10, $7, $8),
              ($1, $9, $11, $4, $5)`,
      [
        workspaceId,
        deviceA.id,
        PUBLIC_ENDPOINT,
        keysA.p256dh,
        keysA.auth,
        "https://updates.push.services.mozilla.com/wpush/v2/sub-410",
        keysB.p256dh,
        keysB.auth,
        deviceB.id,
        "https://updates.push.services.mozilla.com/wpush/v2/sub-404",
        "https://rebound.vendor.org/push/rebind",
      ],
    );

    const eventId = crypto.randomUUID();
    const first = await push.notifyEvent(workspaceId, {
      kind: "message",
      conversationId,
      botId,
      eventId,
    });
    expect(first).toEqual({ sent: 1, skipped: 1, removed: 2, failed: 0 });
    expect(sent.map((s) => s.endpoint)).not.toContain("https://rebound.vendor.org/push/rebind");

    // 404 e 410 foram removidas do banco.
    const remaining = await listActivePushSubscriptions(client, workspaceId);
    expect(remaining.map((r) => r.endpoint).sort()).toEqual(
      [PUBLIC_ENDPOINT, "https://rebound.vendor.org/push/rebind"].sort(),
    );

    // Mesmo evento repetido é deduplicado (nenhum novo envio).
    sent.length = 0;
    const second = await push.notifyEvent(workspaceId, {
      kind: "message",
      conversationId,
      botId,
      eventId,
    });
    expect(second).toEqual({ sent: 0, skipped: 2, removed: 0, failed: 0 });
    expect(sent).toHaveLength(0);

    // Novo evento envia normalmente para a assinatura restante.
    statusByEndpoint = { [PUBLIC_ENDPOINT]: 201 };
    const third = await push.notifyEvent(workspaceId, {
      kind: "approval",
      conversationId,
      botId,
      eventId: crypto.randomUUID(),
    });
    expect(third).toEqual({ sent: 1, skipped: 1, removed: 0, failed: 0 });
    expect(sent).toHaveLength(1);
    const authHeader = sent[0]?.init.headers.Authorization ?? "";
    const jwtMatch = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(authHeader);
    expect(jwtMatch).not.toBeNull();
    expect(verifyVapidJwt(jwtMatch?.[1] ?? "", jwtMatch?.[2] ?? "")?.aud).toBe("https://fcm.googleapis.com");
  });

  test("revogação do dispositivo apaga assinaturas e impede novos envios", async () => {
    const keys = makeClientKeys();
    const sent: string[] = [];
    const push = createPushService({
      client,
      vapidKeyPair: vapid.keyPair,
      subject: ORIGIN,
      resolve: publicResolve,
      send: async (endpoint) => {
        sent.push(endpoint);
        return { status: 201 };
      },
    });
    await client.query(
      "INSERT INTO push_subscription (workspace_id, device_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5)",
      [workspaceId, deviceA.id, PUBLIC_ENDPOINT, keys.p256dh, keys.auth],
    );
    expect(await listActivePushSubscriptions(client, workspaceId)).toHaveLength(1);

    const revoked = await revokeDevice(client, workspaceId, deviceA.id);
    expect(revoked?.revoked).toBe(true);
    expect(await listActivePushSubscriptions(client, workspaceId)).toHaveLength(0);

    const summary = await push.notifyEvent(workspaceId, {
      kind: "message",
      conversationId,
      botId,
      eventId: crypto.randomUUID(),
    });
    expect(summary).toEqual({ sent: 0, skipped: 0, removed: 0, failed: 0 });
    expect(sent).toHaveLength(0);
  });

  test("TurnBridge e ApprovalService entregam payload cifrado sem texto da DM, credencial ou ação de aprovação", async () => {
    const keys = makeClientKeys();
    const captured: Buffer[] = [];
    const push = createPushService({
      client,
      vapidKeyPair: vapid.keyPair,
      subject: ORIGIN,
      resolve: publicResolve,
      send: async (_endpoint, init) => {
        captured.push(Buffer.from(init.body));
        return { status: 201 };
      },
    });
    await client.query(
      "INSERT INTO push_subscription (workspace_id, device_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5)",
      [workspaceId, deviceA.id, PUBLIC_ENDPOINT, keys.p256dh, keys.auth],
    );

    const hub = new RealtimeHub();
    const bridge = new TurnBridge(client, hub, push);
    let listener: ((event: unknown) => void) | undefined;
    bridge.attach({
      subscribe(fn) {
        listener = fn as (event: unknown) => void;
        return () => {};
      },
    });

    const runId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const secretDmText = "Segredo da DM: token=ghp_SUPERSECRETO123456";
    bridge.registerRun(runId, { conversationId });
    listener?.({
      type: "delta",
      workspaceId,
      botId,
      conversationId,
      runId,
      sessionId,
      offset: 0,
      text: secretDmText,
    });
    listener?.({
      type: "done",
      workspaceId,
      botId,
      conversationId,
      runId,
      sessionId,
    });
    await bridge.settled();
    // Aguarda o envio assíncrono do push disparado após commit.
    await new Promise((r) => setTimeout(r, 30));

    expect(captured).toHaveLength(1);
    const firstBody = captured[0];
    if (!firstBody) throw new Error("expected first push body");
    const dmPayloadRaw = decryptWebPushPayload(firstBody, keys.privateKey, keys.auth).toString("utf8");
    const dmPayload = JSON.parse(dmPayloadRaw) as Record<string, unknown>;
    expect(Object.keys(dmPayload).sort()).toEqual(["botId", "conversationId", "eventId", "kind"]);
    expect(dmPayload.kind).toBe("message");
    expect(dmPayload.conversationId).toBe(conversationId);
    expect(dmPayload.botId).toBe(botId);
    expect(dmPayloadRaw).not.toContain("Segredo");
    expect(dmPayloadRaw).not.toContain("ghp_");
    expect(dmPayloadRaw).not.toContain("approve");

    // Agora testa aprovação pendente via ApprovalService + ToolGateway.
    const [sess] = await client.query<{ id: string }>(
      `INSERT INTO bot_session (workspace_id, bot_id, project_id, conversation_id, slot, brain_kind)
       VALUES ($1, $2, $3, $4, 0, 'claude') RETURNING id`,
      [workspaceId, botId, projectId, conversationId],
    );
    const approvalRunId = crypto.randomUUID().toLowerCase();
    const [msg] = await client.query<{ id: string }>(
      `INSERT INTO message (workspace_id, conversation_id, role, text, run_id)
       VALUES ($1, $2, 'owner', 'pode cobrar?', $3) RETURNING id`,
      [workspaceId, conversationId, approvalRunId],
    );
    await client.query(
      `INSERT INTO bot_turn (workspace_id, bot_id, project_id, conversation_id, run_id, message_id, slot, session_id, state)
       VALUES ($1, $2, $3, $4, $5, $6, 0, $7, 'running')`,
      [workspaceId, botId, projectId, conversationId, approvalRunId, msg?.id ?? "", sess?.id ?? ""],
    );
    const approvals = createApprovalService({ sql: client, hub, push });
    const gateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({ grants: new Set(["spend:execute"]) }),
      approvalHook: approvals.approvalHook,
    });
    approvals.attachGateway(gateway);

    const decider = approvals.asToolDecider();
    const res = await decider({
      botId,
      runId: approvalRunId,
      sessionId: sess?.id ?? "",
      callId: "call-1",
      name: "billing.charge",
      args: { amountCents: 500, currency: "BRL" },
    });
    expect(res).toBeUndefined();
    await new Promise((r) => setTimeout(r, 30));

    expect(captured).toHaveLength(2);
    const secondBody = captured[1];
    if (!secondBody) throw new Error("expected second push body");
    const apPayloadRaw = decryptWebPushPayload(secondBody, keys.privateKey, keys.auth).toString("utf8");
    const apPayload = JSON.parse(apPayloadRaw) as Record<string, unknown>;
    expect(Object.keys(apPayload).sort()).toEqual(["botId", "conversationId", "eventId", "kind"]);
    expect(apPayload.kind).toBe("approval");
    expect(apPayload.conversationId).toBe(conversationId);
    expect(apPayloadRaw).not.toContain("BRL");
    expect(apPayloadRaw).not.toContain("billing.charge");
    expect(apPayloadRaw).not.toContain("actions");
  });
});
