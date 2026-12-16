import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { hashToken, newSessionToken } from "../auth/session.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { issueEventTicket, revokeDevice } from "../devices/store.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import {
  AUDIT_CHAIN_LOCK_CLASS,
  type AuditAppendInput,
  AuditValidationError,
  appendAudit,
  auditCanonicalJson,
  auditRowHash,
  GENESIS_HASH,
  lockAuditChain,
  verifyAuditChain,
} from "./chain.ts";

const TIMEOUT = 60_000;
const INSUFFICIENT_PRIVILEGE = "42501";
const CHECK_VIOLATION = "23514";

async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    const e = err as { code?: string; cause?: { code?: string } };
    return e.code ?? e.cause?.code;
  }
}

async function createWorkspace(client: SqlClient, name: string): Promise<{ workspaceId: string; memberId: string }> {
  const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ($1) RETURNING id", [name]);
  if (!ws) throw new Error("workspace seed");
  const [owner] = await client.query<{ id: string }>(
    "INSERT INTO member (workspace_id, email, role) VALUES ($1, $2, 'owner') RETURNING id",
    [ws.id, `${name.toLowerCase()}@exemplo.test`],
  );
  if (!owner) throw new Error("member seed");
  return { workspaceId: ws.id, memberId: owner.id };
}

async function createDevice(client: SqlClient, workspaceId: string, memberId: string, label: string): Promise<string> {
  const token = newSessionToken();
  const [row] = await client.query<{ id: string }>(
    "INSERT INTO device (workspace_id, member_id, label, kind, token_hash) VALUES ($1, $2, $3, 'desktop', $4) RETURNING id",
    [workspaceId, memberId, label, hashToken(token)],
  );
  if (!row) throw new Error("device seed");
  return row.id;
}

/**
 * Simula adulteração direta no banco por um atacante com acesso privilegiado (desativa temporariamente
 * o trigger de imutabilidade no PGlite de teste, executa o comando e reativa o trigger).
 */
async function tamperAsAdmin(client: SqlClient, fn: () => Promise<void>): Promise<void> {
  await client.exec("ALTER TABLE audit_log DISABLE TRIGGER audit_log_immutable_trg");
  try {
    await fn();
  } finally {
    await client.exec("ALTER TABLE audit_log ENABLE TRIGGER audit_log_immutable_trg");
  }
}

describe("auditoria encadeada (M2-07 / #173)", () => {
  let client: SqlClient;

  beforeAll(async () => {
    ({ client } = await createPgliteClient());
    await migrate(client);
  }, TIMEOUT);

  afterAll(async () => {
    await client.close();
  });

  test("serialização canônica e SHA-256 são determinísticos", () => {
    const a = auditCanonicalJson({
      b: 2,
      a: 1,
      nested: { z: true, y: undefined, x: new Date("2026-12-15T12:00:00Z") },
    });
    const b = auditCanonicalJson({ nested: { x: new Date("2026-12-15T12:00:00.000Z"), z: true }, a: 1, b: 2 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":1,"b":2,"nested":{"x":"2026-12-15T12:00:00.000Z","z":true}}');

    const id = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const createdAt = new Date("2026-12-15T12:00:00.123Z");
    const h1 = auditRowHash(
      {
        id: id.toUpperCase(),
        workspaceId: workspaceId.toUpperCase(),
        seq: 1,
        actorType: "owner",
        actorId: "owner-1",
        botId: null,
        action: "device.revoked",
        target: "device:123",
        purpose: "device_revocation",
        result: "succeeded",
        createdAt,
      },
      GENESIS_HASH,
    );
    const h2 = auditRowHash(
      {
        id: id.toLowerCase(),
        workspaceId: workspaceId.toLowerCase(),
        seq: 1,
        actorType: "owner",
        actorId: "owner-1",
        botId: null,
        action: "device.revoked",
        target: "device:123",
        purpose: "device_revocation",
        result: "succeeded",
        createdAt,
      },
      GENESIS_HASH,
    );
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
  });

  test("encadeia registros em sequência contígua e verifica cadeia íntegra", async () => {
    const { workspaceId, memberId } = await createWorkspace(client, "CadeiaIntegra");

    expect(await verifyAuditChain(client, workspaceId)).toEqual({
      ok: true,
      checked: 0,
      verifiedThrough: 0,
      headSeq: 0,
      headHash: null,
    });

    const r1 = await client.transaction((tx) =>
      appendAudit(tx, {
        workspaceId,
        actor: { type: "owner", id: memberId },
        action: "device.revoked",
        target: `device:${crypto.randomUUID()}`,
        purpose: "device_revocation",
        result: "succeeded",
      }),
    );
    const r2 = await client.transaction((tx) =>
      appendAudit(tx, {
        workspaceId,
        actor: { type: "system", id: "system" },
        action: "proposal.accepted",
        target: `proposal:${crypto.randomUUID()}`,
        purpose: "instruction_governance",
        result: "allowed",
      }),
    );
    const r3 = await client.transaction((tx) =>
      appendAudit(tx, {
        workspaceId,
        actor: { type: "bot", id: crypto.randomUUID() },
        botId: crypto.randomUUID(),
        action: "tool.denied",
        target: "tool:git_push",
        purpose: "policy_enforcement",
        result: "denied",
      }),
    );

    expect(r1.seq).toBe(1);
    expect(r1.previousHash).toBe(GENESIS_HASH);
    expect(r2.seq).toBe(2);
    expect(r2.previousHash).toBe(r1.hash);
    expect(r3.seq).toBe(3);
    expect(r3.previousHash).toBe(r2.hash);

    expect(await verifyAuditChain(client, workspaceId)).toEqual({
      ok: true,
      checked: 3,
      verifiedThrough: 3,
      headSeq: 3,
      headHash: r3.hash,
    });

    expect(await verifyAuditChain(client, workspaceId, { fromSeq: 2, toSeq: 3 })).toEqual({
      ok: true,
      checked: 2,
      verifiedThrough: 3,
      headSeq: 3,
      headHash: r3.hash,
    });
  });

  test("concorrência: anexos paralelos no mesmo workspace mantêm sequência e cadeia válidas sem bloquear outros workspaces", async () => {
    const wsA = await createWorkspace(client, "ConcorrenciaA");
    const wsB = await createWorkspace(client, "ConcorrenciaB");

    // Confirma que a trava transacional usa chaves distintas por workspace no Postgres (pg_locks).
    const lockObjA = await client.transaction(async (tx) => {
      await lockAuditChain(tx, wsA.workspaceId);
      const [row] = await tx.query<{ objid: number }>(
        "SELECT objid FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND granted = true",
        [AUDIT_CHAIN_LOCK_CLASS],
      );
      return row?.objid;
    });
    const lockObjB = await client.transaction(async (tx) => {
      await lockAuditChain(tx, wsB.workspaceId);
      const [row] = await tx.query<{ objid: number }>(
        "SELECT objid FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND granted = true",
        [AUDIT_CHAIN_LOCK_CLASS],
      );
      return row?.objid;
    });
    expect(lockObjA).toBeDefined();
    expect(lockObjB).toBeDefined();
    expect(lockObjA).not.toBe(lockObjB);

    const countA = 16;
    const countB = 10;
    const tasks = [
      ...Array.from({ length: countA }, (_, i) =>
        client.transaction((tx) =>
          appendAudit(tx, {
            workspaceId: wsA.workspaceId,
            actor: { type: "owner", id: wsA.memberId },
            action: "policy.checked",
            target: `resource:a-${i}`,
            purpose: "concurrency_check",
            result: "allowed",
          }),
        ),
      ),
      ...Array.from({ length: countB }, (_, i) =>
        client.transaction((tx) =>
          appendAudit(tx, {
            workspaceId: wsB.workspaceId,
            actor: { type: "owner", id: wsB.memberId },
            action: "policy.checked",
            target: `resource:b-${i}`,
            purpose: "concurrency_check",
            result: "allowed",
          }),
        ),
      ),
    ];

    const records = await Promise.all(tasks);
    const seqsA = records
      .filter((r) => r.workspaceId === wsA.workspaceId)
      .map((r) => r.seq)
      .sort((a, b) => a - b);
    const seqsB = records
      .filter((r) => r.workspaceId === wsB.workspaceId)
      .map((r) => r.seq)
      .sort((a, b) => a - b);

    expect(seqsA).toEqual(Array.from({ length: countA }, (_, i) => i + 1));
    expect(seqsB).toEqual(Array.from({ length: countB }, (_, i) => i + 1));

    const checkA = await verifyAuditChain(client, wsA.workspaceId);
    const checkB = await verifyAuditChain(client, wsB.workspaceId);
    expect(checkA.ok).toBe(true);
    expect(checkA.checked).toBe(countA);
    expect(checkA.verifiedThrough).toBe(countA);
    expect(checkB.ok).toBe(true);
    expect(checkB.checked).toBe(countB);
    expect(checkB.verifiedThrough).toBe(countB);

    // Transação revertida após appendAudit não cria buraco na sequência do workspace.
    await expect(
      client.transaction(async (tx) => {
        await appendAudit(tx, {
          workspaceId: wsA.workspaceId,
          actor: { type: "owner", id: wsA.memberId },
          action: "policy.checked",
          target: "resource:rollback",
          purpose: "concurrency_check",
          result: "allowed",
        });
        throw new Error("abort_after_audit");
      }),
    ).rejects.toThrow("abort_after_audit");

    const afterRollback = await client.transaction((tx) =>
      appendAudit(tx, {
        workspaceId: wsA.workspaceId,
        actor: { type: "owner", id: wsA.memberId },
        action: "policy.checked",
        target: "resource:after-rollback",
        purpose: "concurrency_check",
        result: "allowed",
      }),
    );
    expect(afterRollback.seq).toBe(countA + 1);
    expect((await verifyAuditChain(client, wsA.workspaceId)).ok).toBe(true);
  });

  test("recusa UPDATE, DELETE e TRUNCATE em audit_log e revoga privilégios destrutivos de PUBLIC", async () => {
    const { workspaceId, memberId } = await createWorkspace(client, "Imutavel");
    const rec = await client.transaction((tx) =>
      appendAudit(tx, {
        workspaceId,
        actor: { type: "owner", id: memberId },
        action: "device.revoked",
        target: `device:${crypto.randomUUID()}`,
        purpose: "device_revocation",
        result: "succeeded",
      }),
    );

    expect(await sqlState(client.query("UPDATE audit_log SET result = 'denied' WHERE id = $1", [rec.id]))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await sqlState(client.query("DELETE FROM audit_log WHERE id = $1", [rec.id]))).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await sqlState(client.exec("TRUNCATE TABLE audit_log"))).toBe(INSUFFICIENT_PRIVILEGE);

    const [privs] = await client.query<{ can_update: boolean; can_delete: boolean; can_truncate: boolean }>(
      `SELECT has_table_privilege('public', 'audit_log', 'UPDATE') AS can_update,
              has_table_privilege('public', 'audit_log', 'DELETE') AS can_delete,
              has_table_privilege('public', 'audit_log', 'TRUNCATE') AS can_truncate`,
    );
    expect(privs).toEqual({ can_update: false, can_delete: false, can_truncate: false });
  });

  test("verifyAuditChain detecta adulteração de conteúdo (hash), elo quebrado (previous_hash) e lacuna (missing_seq)", async () => {
    // Caso 1: campo adulterado -> falha de hash
    const wsHash = await createWorkspace(client, "AdulteradoHash");
    for (let i = 0; i < 3; i++) {
      await client.transaction((tx) =>
        appendAudit(tx, {
          workspaceId: wsHash.workspaceId,
          actor: { type: "owner", id: wsHash.memberId },
          action: "policy.checked",
          target: `tool:item-${i}`,
          purpose: "tamper_test",
          result: "allowed",
        }),
      );
    }
    await tamperAsAdmin(client, async () => {
      await client.query("UPDATE audit_log SET result = 'denied' WHERE workspace_id = $1 AND seq = 2", [
        wsHash.workspaceId,
      ]);
    });
    const brokenHash = await verifyAuditChain(client, wsHash.workspaceId);
    expect(brokenHash.ok).toBe(false);
    expect(brokenHash.verifiedThrough).toBe(1);
    expect(brokenHash.firstInvalidSeq).toBe(2);
    expect(brokenHash.firstBreak).toEqual({ seq: 2, reason: "hash" });

    // Caso 2: previous_hash adulterado -> falha de previous_hash
    const wsPrev = await createWorkspace(client, "AdulteradoPrev");
    for (let i = 0; i < 3; i++) {
      await client.transaction((tx) =>
        appendAudit(tx, {
          workspaceId: wsPrev.workspaceId,
          actor: { type: "owner", id: wsPrev.memberId },
          action: "policy.checked",
          target: `tool:prev-${i}`,
          purpose: "tamper_test",
          result: "allowed",
        }),
      );
    }
    await tamperAsAdmin(client, async () => {
      await client.query("UPDATE audit_log SET previous_hash = $2 WHERE workspace_id = $1 AND seq = 2", [
        wsPrev.workspaceId,
        "f".repeat(64),
      ]);
    });
    const brokenPrev = await verifyAuditChain(client, wsPrev.workspaceId);
    expect(brokenPrev.ok).toBe(false);
    expect(brokenPrev.verifiedThrough).toBe(1);
    expect(brokenPrev.firstInvalidSeq).toBe(2);
    expect(brokenPrev.firstBreak).toEqual({ seq: 2, reason: "previous_hash" });

    // Caso 3: registro removido no meio -> lacuna de sequência (missing_seq)
    const wsGap = await createWorkspace(client, "AdulteradoLacuna");
    for (let i = 0; i < 3; i++) {
      await client.transaction((tx) =>
        appendAudit(tx, {
          workspaceId: wsGap.workspaceId,
          actor: { type: "owner", id: wsGap.memberId },
          action: "policy.checked",
          target: `tool:gap-${i}`,
          purpose: "tamper_test",
          result: "allowed",
        }),
      );
    }
    await tamperAsAdmin(client, async () => {
      await client.query("DELETE FROM audit_log WHERE workspace_id = $1 AND seq = 2", [wsGap.workspaceId]);
    });
    const brokenGap = await verifyAuditChain(client, wsGap.workspaceId);
    expect(brokenGap.ok).toBe(false);
    expect(brokenGap.verifiedThrough).toBe(1);
    expect(brokenGap.firstInvalidSeq).toBe(2);
    expect(brokenGap.firstBreak).toEqual({ seq: 2, reason: "missing_seq" });

    // Caso 4: primeiro registro removido -> lacuna em seq = 1
    const wsFirst = await createWorkspace(client, "AdulteradoPrimeiro");
    for (let i = 0; i < 2; i++) {
      await client.transaction((tx) =>
        appendAudit(tx, {
          workspaceId: wsFirst.workspaceId,
          actor: { type: "owner", id: wsFirst.memberId },
          action: "policy.checked",
          target: `tool:first-${i}`,
          purpose: "tamper_test",
          result: "allowed",
        }),
      );
    }
    await tamperAsAdmin(client, async () => {
      await client.query("DELETE FROM audit_log WHERE workspace_id = $1 AND seq = 1", [wsFirst.workspaceId]);
    });
    const brokenFirst = await verifyAuditChain(client, wsFirst.workspaceId);
    expect(brokenFirst.ok).toBe(false);
    expect(brokenFirst.verifiedThrough).toBe(0);
    expect(brokenFirst.firstInvalidSeq).toBe(1);
    expect(brokenFirst.firstBreak).toEqual({ seq: 1, reason: "missing_seq" });
  });

  test("evento com dados sensíveis não persiste argumentos, segredos ou texto de mensagem", async () => {
    const { workspaceId, memberId } = await createWorkspace(client, "SemConteudo");
    const secretToken = "ghp_SEGREDO_MUITO_SENSIVEL_1234567890";
    const messageBody = "Conteúdo privado da conversa com senha super secreta";

    // Mesmo que um chamador passe campos extras (args/content/secret/text), eles são descartados.
    const dirtyInput = {
      workspaceId,
      actor: { type: "owner" as const, id: memberId },
      action: "secret.read",
      target: `secret:${crypto.randomUUID()}`,
      purpose: "git_proxy",
      result: "allowed" as const,
      args: { token: secretToken, command: "git push" },
      params: { password: "minha-senha-secreta" },
      content: messageBody,
      text: messageBody,
      secret: secretToken,
    } as unknown as AuditAppendInput;

    const record = await client.transaction((tx) => appendAudit(tx, dirtyInput));
    const rows = await client.query<Record<string, unknown>>("SELECT * FROM audit_log WHERE id = $1", [record.id]);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain(messageBody);
    expect(serialized).not.toContain("minha-senha-secreta");
    expect(serialized).not.toContain("git push");

    // Texto livre / argumentos em target ou purpose são recusados na validação e no CHECK do banco.
    await expect(
      client.transaction((tx) =>
        appendAudit(tx, {
          workspaceId,
          actor: { type: "owner", id: memberId },
          action: "secret.read",
          target: `secret:valor ${secretToken}`,
          purpose: "git_proxy",
          result: "allowed",
        }),
      ),
    ).rejects.toBeInstanceOf(AuditValidationError);

    await expect(
      client.transaction((tx) =>
        appendAudit(tx, {
          workspaceId,
          actor: { type: "owner", id: memberId },
          action: "secret.read",
          target: "secret:abc",
          purpose: `mensagem: ${messageBody}`,
          result: "allowed",
        }),
      ),
    ).rejects.toBeInstanceOf(AuditValidationError);

    expect(
      await sqlState(
        client.query(
          `INSERT INTO audit_log
             (workspace_id, seq, actor_type, actor_id, action, target, purpose, result, previous_hash, hash)
           VALUES ($1, 99, 'owner', $2, 'secret.read', 'target com espaco e segredo', 'git_proxy', 'allowed', $3, $3)`,
          [workspaceId, memberId, GENESIS_HASH],
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  test("falha de auditoria impede a ação sensível (revogação de dispositivo é desfeita por completo)", async () => {
    const { workspaceId, memberId } = await createWorkspace(client, "FalhaAuditoria");
    const deviceId = await createDevice(client, workspaceId, memberId, "Laptop");
    const issued = await issueEventTicket(client, { deviceId, workspaceId, memberId });
    expect(typeof issued).toBe("object");

    // 1) Falha na gravação da auditoria aborta a revogação: dispositivo, ticket e eventos ficam intactos.
    await expect(
      revokeDevice(client, workspaceId, deviceId, {
        actor: { type: "owner", id: memberId },
        recordAudit: async () => {
          throw new Error("audit_unavailable");
        },
      }),
    ).rejects.toThrow("audit_unavailable");

    const [afterFailure] = await client.query<{
      revoked: boolean;
      pending_tickets: number;
      events: number;
      audits: number;
    }>(
      `SELECT (SELECT revoked_at IS NOT NULL FROM device WHERE id = $1) AS revoked,
              (SELECT count(*)::int FROM event_ticket WHERE device_id = $1 AND consumed_at IS NULL) AS pending_tickets,
              (SELECT count(*)::int FROM workspace_event WHERE workspace_id = $2) AS events,
              (SELECT count(*)::int FROM audit_log WHERE workspace_id = $2) AS audits`,
      [deviceId, workspaceId],
    );
    expect(afterFailure).toEqual({ revoked: false, pending_tickets: 1, events: 0, audits: 0 });

    // 2) Falha de validação da própria appendAudit também desfaz a transação inteira.
    await expect(
      revokeDevice(client, workspaceId, deviceId, {
        actor: { type: "owner", id: "ator invalido com espaco" },
      }),
    ).rejects.toBeInstanceOf(AuditValidationError);

    const [afterInvalid] = await client.query<{ revoked: boolean; pending_tickets: number; audits: number }>(
      `SELECT (SELECT revoked_at IS NOT NULL FROM device WHERE id = $1) AS revoked,
              (SELECT count(*)::int FROM event_ticket WHERE device_id = $1 AND consumed_at IS NULL) AS pending_tickets,
              (SELECT count(*)::int FROM audit_log WHERE workspace_id = $2) AS audits`,
      [deviceId, workspaceId],
    );
    expect(afterInvalid).toEqual({ revoked: false, pending_tickets: 1, audits: 0 });

    // 3) Com auditoria saudável, a revogação conclui e grava o registro encadeado na mesma transação.
    const ok = await revokeDevice(client, workspaceId, deviceId, {
      actor: { type: "owner", id: memberId },
    });
    expect(ok?.revoked).toBe(true);

    const [afterOk] = await client.query<{
      revoked: boolean;
      pending_tickets: number;
      audit_action: string;
      audit_target: string;
      audit_purpose: string;
      audit_result: string;
      audit_actor_type: string;
      audit_actor_id: string;
    }>(
      `SELECT (SELECT revoked_at IS NOT NULL FROM device WHERE id = $1) AS revoked,
              (SELECT count(*)::int FROM event_ticket WHERE device_id = $1 AND consumed_at IS NULL) AS pending_tickets,
              a.action AS audit_action,
              a.target AS audit_target,
              a.purpose AS audit_purpose,
              a.result AS audit_result,
              a.actor_type AS audit_actor_type,
              a.actor_id AS audit_actor_id
         FROM audit_log a
        WHERE a.workspace_id = $2`,
      [deviceId, workspaceId],
    );
    expect(afterOk).toEqual({
      revoked: true,
      pending_tickets: 0,
      audit_action: "device.revoked",
      audit_target: `device:${deviceId.toLowerCase()}`,
      audit_purpose: "device_revocation",
      audit_result: "succeeded",
      audit_actor_type: "owner",
      audit_actor_id: memberId.toLowerCase(),
    });
    expect((await verifyAuditChain(client, workspaceId)).ok).toBe(true);
  });
});
