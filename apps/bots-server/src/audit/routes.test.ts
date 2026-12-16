import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decodeAuditIntegrity, decodeAuditList } from "../../../../packages/contracts/src/bots/usage-audit.ts";
import { createApp } from "../app.ts";
import { hashToken, newSessionToken } from "../auth/session.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { AuditValidationError, appendAudit } from "./chain.ts";

const TIMEOUT = 60_000;
const FACE = JSON.stringify({ color: "violet", accessory: "none" });
const BRAIN = JSON.stringify({ kind: "claude", model: "claude-sonnet-5-5" });

interface AuditWorkspace {
  workspaceId: string;
  memberId: string;
  botA: string;
  botB: string;
  deviceToken: string;
}

async function seedWorkspace(client: SqlClient, name: string): Promise<AuditWorkspace> {
  const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ($1) RETURNING id", [name]);
  if (!ws) throw new Error("ws");
  const workspaceId = ws.id.toLowerCase();

  const [mem] = await client.query<{ id: string }>(
    "INSERT INTO member (workspace_id, email, role) VALUES ($1, $2, 'owner') RETURNING id",
    [workspaceId, `${name.toLowerCase().replace(/[^a-z0-9]/g, "")}@exemplo.test`],
  );
  if (!mem) throw new Error("mem");
  const memberId = mem.id.toLowerCase();

  const [b1] = await client.query<{ id: string }>(
    "INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'Ana', $2::jsonb, $3::jsonb) RETURNING id",
    [workspaceId, FACE, BRAIN],
  );
  const [b2] = await client.query<{ id: string }>(
    "INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'Bia', $2::jsonb, $3::jsonb) RETURNING id",
    [workspaceId, FACE, BRAIN],
  );
  if (!b1 || !b2) throw new Error("bots");

  const token = newSessionToken();
  await client.query(
    "INSERT INTO device (workspace_id, member_id, label, kind, token_hash) VALUES ($1, $2, 'PC', 'desktop', $3)",
    [workspaceId, memberId, hashToken(token)],
  );

  return {
    workspaceId,
    memberId,
    botA: b1.id.toLowerCase(),
    botB: b2.id.toLowerCase(),
    deviceToken: token,
  };
}

describe("consulta e integridade de auditoria (M2-12, #188)", () => {
  let client: SqlClient;
  let app: ReturnType<typeof createApp>;
  let wsMain: AuditWorkspace;
  let wsOther: AuditWorkspace;

  beforeAll(async () => {
    ({ client } = await createPgliteClient());
    await migrate(client);
    wsMain = await seedWorkspace(client, "AuditPrincipal");
    wsOther = await seedWorkspace(client, "AuditOutro");
    app = createApp({
      isReady: async () => true,
      audit: { client, webOrigin: "https://bots.exemplo.test" },
    });

    const entries = [
      {
        actor: { type: "owner" as const, id: wsMain.memberId },
        botId: wsMain.botA,
        action: "approval.decide",
        target: `approval:${crypto.randomUUID()}`,
        purpose: "tool_approval",
        result: "allowed" as const,
        createdAt: new Date("2026-12-01T10:00:00.000Z"),
      },
      {
        actor: { type: "bot" as const, id: wsMain.botA },
        botId: wsMain.botA,
        action: "tool.execute",
        target: "repo:disruptive",
        purpose: "read_code",
        result: "succeeded" as const,
        createdAt: new Date("2026-12-01T10:00:00.000Z"), // empate de timestamp com seq 1
      },
      {
        actor: { type: "owner" as const, id: wsMain.memberId },
        botId: wsMain.botB,
        action: "approval.decide",
        target: `approval:${crypto.randomUUID()}`,
        purpose: "tool_approval",
        result: "denied" as const,
        createdAt: new Date("2026-12-02T10:00:00.000Z"),
      },
      {
        actor: { type: "bot" as const, id: wsMain.botB },
        botId: wsMain.botB,
        action: "secret.use",
        target: `secret:${crypto.randomUUID()}`,
        purpose: "environment",
        result: "blocked" as const,
        createdAt: new Date("2026-12-03T10:00:00.000Z"),
      },
      {
        actor: { type: "system" as const, id: "bots-server" },
        botId: null,
        action: "vault.revoke",
        target: `secret:${crypto.randomUUID()}`,
        purpose: "owner_revoke",
        result: "succeeded" as const,
        createdAt: new Date("2026-12-04T10:00:00.000Z"),
      },
    ];

    for (const entry of entries) {
      await client.transaction((tx) => appendAudit(tx, { workspaceId: wsMain.workspaceId, ...entry }));
    }

    // Outro workspace não aparece nas consultas de wsMain.
    await client.transaction((tx) =>
      appendAudit(tx, {
        workspaceId: wsOther.workspaceId,
        actor: { type: "owner", id: wsOther.memberId },
        botId: wsOther.botA,
        action: "approval.decide",
        target: "approval:outro",
        purpose: "tool_approval",
        result: "allowed",
        createdAt: new Date("2026-12-05T10:00:00.000Z"),
      }),
    );
  }, TIMEOUT);

  afterAll(async () => {
    await client.close();
  });

  function authGet(path: string, token = wsMain.deviceToken): Promise<Response> {
    return Promise.resolve(app.request(path, { headers: { Authorization: `Bearer ${token}` } }));
  }

  test("filtros por ator, ação, resultado, botId e período", async () => {
    // Filtro por actorId (normaliza UUID em maiúsculas)
    const byActor = decodeAuditList(
      await (await authGet(`/api/v1/audit?actorId=${wsMain.memberId.toUpperCase()}`)).json(),
    );
    expect(byActor.items.map((i) => i.seq)).toEqual([3, 1]);

    // Filtro por action
    const byAction = decodeAuditList(await (await authGet("/api/v1/audit?action=approval.decide")).json());
    expect(byAction.items.map((i) => i.seq)).toEqual([3, 1]);

    // Filtro por result
    const byResult = decodeAuditList(await (await authGet("/api/v1/audit?result=blocked")).json());
    expect(byResult.items.map((i) => i.seq)).toEqual([4]);

    // Filtro combinado (actorId + action + result)
    const combined = decodeAuditList(
      await (await authGet(`/api/v1/audit?actorId=${wsMain.memberId}&action=approval.decide&result=denied`)).json(),
    );
    expect(combined.items.map((i) => i.seq)).toEqual([3]);

    // Filtro por botId
    const byBot = decodeAuditList(await (await authGet(`/api/v1/audit?botId=${wsMain.botA}`)).json());
    expect(byBot.items.map((i) => i.seq)).toEqual([2, 1]);

    // Filtro por período [from, to)
    const byPeriod = decodeAuditList(
      await (
        await authGet(
          `/api/v1/audit?from=${encodeURIComponent("2026-12-02T00:00:00.000Z")}&to=${encodeURIComponent("2026-12-04T00:00:00.000Z")}`,
        )
      ).json(),
    );
    expect(byPeriod.items.map((i) => i.seq)).toEqual([4, 3]);

    // Item sem botId omite o campo opcional
    const sys = decodeAuditList(await (await authGet("/api/v1/audit?actorId=bots-server")).json());
    expect(sys.items).toHaveLength(1);
    expect("botId" in (sys.items[0] ?? {})).toBe(false);
  });

  test("paginação por cursor percorre toda a trilha (incluindo empate de horário) e recusa cursor com filtro trocado", async () => {
    const seqs: number[] = [];
    let cursor: string | null = null;
    let firstCursor: string | null = null;

    do {
      const qs = new URLSearchParams({ limit: "2" });
      if (cursor !== null) qs.set("after", cursor);
      const res = await authGet(`/api/v1/audit?${qs.toString()}`);
      expect(res.status).toBe(200);
      const page = decodeAuditList(await res.json());
      seqs.push(...page.items.map((i) => i.seq));
      if (firstCursor === null) firstCursor = page.nextCursor;
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(seqs).toEqual([5, 4, 3, 2, 1]);

    // Cursor vinculado aos filtros: trocar result retorna 400.
    const bad = await authGet(`/api/v1/audit?result=allowed&after=${encodeURIComponent(firstCursor ?? "")}`);
    expect(bad.status).toBe(400);
  });

  test("auditoria recusa conteúdo de conversa, segredos e caminhos pessoais (sentinela)", async () => {
    const sentinels = [
      "SENTINELA_CONVERSA_PRIVADA_01",
      "sk-SENTINELA_CHAVE_SECRETA_02",
      "C:\\Users\\sentinela-local\\segredo.txt",
      "/home/sentinela-local/.ssh/id_rsa",
    ];
    for (const s of sentinels) {
      await expect(
        client.transaction((tx) =>
          appendAudit(tx, {
            workspaceId: wsMain.workspaceId,
            actor: { type: "owner", id: wsMain.memberId },
            action: s,
            target: "tool:read",
            purpose: "test",
            result: "allowed",
          }),
        ),
      ).rejects.toThrow(AuditValidationError);
    }

    const res = await authGet("/api/v1/audit");
    const raw = await res.text();
    for (const s of sentinels) {
      expect(raw).not.toContain(s);
    }
  });

  test("rejeita entradas inválidas e não expõe comandos que alteram histórico", async () => {
    expect((await app.request("/api/v1/audit")).status).toBe(401);
    expect((await app.request("/api/v1/audit/integrity")).status).toBe(401);
    expect((await authGet("/api/v1/audit?result=invalido")).status).toBe(400);
    expect((await authGet("/api/v1/audit?action=INVALIDA")).status).toBe(400);
    expect((await authGet("/api/v1/audit?unknown=1")).status).toBe(400);
    expect((await authGet("/api/v1/audit/integrity?force=1")).status).toBe(400);

    for (const method of ["POST", "PATCH", "DELETE"]) {
      const r1 = await app.request("/api/v1/audit", {
        method,
        headers: { Authorization: `Bearer ${wsMain.deviceToken}` },
      });
      expect(r1.status).toBe(404);
      const r2 = await app.request("/api/v1/audit/integrity", {
        method,
        headers: { Authorization: `Bearer ${wsMain.deviceToken}` },
      });
      expect(r2.status).toBe(404);
    }
  });

  test("GET /api/v1/audit/integrity confirma cadeia íntegra e detecta adulteração na cadeia", async () => {
    const okRes = await authGet("/api/v1/audit/integrity");
    expect(okRes.status).toBe(200);
    const intact = decodeAuditIntegrity(await okRes.json());
    expect(intact).toEqual({
      ok: true,
      checked: 5,
      verifiedThrough: 5,
      headSeq: 5,
    });

    // Simula violação de banco fora da aplicação (desabilitando trigger em teste) no seq 3.
    await client.exec("ALTER TABLE audit_log DISABLE TRIGGER audit_log_immutable_trg");
    try {
      await client.query("UPDATE audit_log SET result = 'allowed' WHERE workspace_id = $1 AND seq = 3", [
        wsMain.workspaceId,
      ]);
    } finally {
      await client.exec("ALTER TABLE audit_log ENABLE TRIGGER audit_log_immutable_trg");
    }

    const brokenRes = await authGet("/api/v1/audit/integrity");
    expect(brokenRes.status).toBe(200);
    const broken = decodeAuditIntegrity(await brokenRes.json());
    expect(broken).toEqual({
      ok: false,
      checked: 2,
      verifiedThrough: 2,
      headSeq: 5,
      firstInvalidSeq: 3,
      reason: "hash",
    });

    // Outro workspace segue íntegro e isolado.
    const otherRes = await authGet("/api/v1/audit/integrity", wsOther.deviceToken);
    expect(otherRes.status).toBe(200);
    expect(decodeAuditIntegrity(await otherRes.json())).toEqual({
      ok: true,
      checked: 1,
      verifiedThrough: 1,
      headSeq: 1,
    });
  });
});
