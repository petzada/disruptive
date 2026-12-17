// Testes obrigatórios da fila de envio de e-mail (spec M4-02 §Regras 6 a 8 e §Testes obrigatórios; issue #287): envio
// idempotente sem duplicar em retry, rascunho aprovado envia uma vez, envio incerto nunca repete, recuperação depois de
// queda, nova tentativa só quando o servidor com certeza recusou, e acesso conferido de novo antes de enviar.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import {
  captureLogs,
  login,
  makeDeviceApp,
  ORIGIN,
  pairDevice,
  setupDatabase,
  type TestApp,
} from "../testing/devices.ts";
import { fakeVault, grantMail, type MailTurn, seedBot, seedMailAccount, seedTurn } from "../testing/mail-bots.ts";
import { createToolGateway } from "../tools/gateway.ts";
import { type MailCredentials, MailSendError, type OutgoingMail } from "./adapter.ts";
import { createMailOutbox, enqueueMail } from "./outbox.ts";

const TIMEOUT = 60_000;
const PASSWORD = `sentinela-senha-de-app-${crypto.randomUUID()}`;
const vault = fakeVault(PASSWORD);

let client: SqlClient;
let app: TestApp;
let token: string;
let ws: string;
let project: string;
let now = new Date();

type Sent = { account: MailCredentials; mail: OutgoingMail };
let sent: Sent[] = [];
let failure: (() => Error) | undefined;

function outbox() {
  return createMailOutbox({
    client,
    socket: vault.socket,
    clock: () => now,
    send: async (account, mail) => {
      if (failure) throw failure();
      sent.push({ account, mail });
    },
  });
}

async function setup(access: { canSend?: boolean } = { canSend: true }) {
  const bot = await seedBot(client, ws, [project]);
  const { accountId } = await seedMailAccount(client, ws, project, {
    address: `caixa.${bot.slice(0, 8)}@servico.test`,
  });
  await grantMail(client, { workspaceId: ws, accountId, botId: bot, projectId: project, ...access });
  const turn = await seedTurn(client, { workspaceId: ws, projectId: project, botId: bot });
  return { bot, accountId, turn };
}

function enqueue(turn: MailTurn, accountId: string, callId = "c-1", to = ["cliente@empresa.test"]) {
  return client.transaction((tx) =>
    enqueueMail(tx, {
      workspaceId: ws,
      accountId,
      botId: turn.botId,
      runId: turn.runId,
      callId,
      recipients: to,
      subject: "Resumo",
      body: "Segue o resumo.",
    }),
  );
}

async function row(id: string) {
  const [r] = await client.query<{ state: string; error_code: string | null; attempts: number }>(
    "SELECT state, error_code, attempts FROM mail_outbox WHERE id = $1",
    [id],
  );
  return r;
}

beforeAll(async () => {
  ({ client } = await setupDatabase());
  ({ app } = makeDeviceApp(client));
  ({ token } = await pairDevice(app, await login(app)));
  const [p] = await client.query<{ id: string; workspace_id: string }>(
    "SELECT id, workspace_id FROM project WHERE personal",
  );
  if (!p) throw new Error("projeto");
  ws = p.workspace_id;
  project = p.id;
}, TIMEOUT);

beforeEach(async () => {
  sent = [];
  failure = undefined;
  vault.state.down = false;
  now = new Date(Date.now() + 1_000);
  // Nada de outro teste fica na fila: cada teste vê só as suas linhas.
  await client.exec("UPDATE mail_outbox SET state = 'failed' WHERE state IN ('queued', 'sending')");
});

afterAll(async () => {
  await client.close();
});

describe("uma vez só", () => {
  test("a mesma chamada repetida devolve a mesma linha e sai uma vez; ticks concorrentes não duplicam", async () => {
    const { accountId, turn } = await setup();
    const first = await enqueue(turn, accountId);
    const again = await enqueue(turn, accountId);
    expect(first.created).toBe(true);
    expect(again).toEqual({ id: first.id, created: false });

    const queue = outbox();
    const [a, b] = await Promise.all([queue.tick(), queue.tick()]);
    expect(a + b).toBe(1);
    expect(await queue.tick()).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.mail).toMatchObject({ to: ["cliente@empresa.test"], subject: "Resumo", text: "Segue o resumo." });
    expect(sent[0]?.account.password).toBe(PASSWORD);
    expect((await row(first.id))?.state).toBe("sent");
    // Repetir depois de enviado continua devolvendo a mesma linha, sem novo envio.
    expect((await enqueue(turn, accountId)).id).toBe(first.id);
    expect(await queue.tick()).toBe(0);
    expect(sent).toHaveLength(1);
  });

  test("rascunho de e-mail aprovado (até com a decisão repetida) sai uma vez", async () => {
    const { bot, accountId, turn } = await setup();
    const created = await createToolGateway({ sql: client }).evaluate({
      botId: bot,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: crypto.randomUUID(),
      name: "draft.create",
      args: {
        channelKind: "email",
        accountId,
        target: "Cliente@Empresa.test, ana@parceiro.test",
        subject: "Proposta",
        body: "Rascunho",
      },
    });
    if (created.status !== "allowed") throw new Error(JSON.stringify(created));
    const draftId = (created.result as { id: string }).id;
    const [draft] = await client.query<{ target: string; account_id: string }>(
      "SELECT target, account_id FROM decision_draft WHERE id = $1",
      [draftId],
    );
    expect(draft).toEqual({ target: "cliente@empresa.test, ana@parceiro.test", account_id: accountId });

    const decide = (key: string) =>
      app.request(`/api/v1/drafts/${draftId}/decision`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          origin: ORIGIN,
          "idempotency-key": key,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, decision: "approve", editedBody: "Texto revisado" }),
      });
    // Dois dispositivos aprovando ao mesmo tempo: uma aprovação vale, a outra devolve o mesmo cartão ou conflito.
    const together = await Promise.all([decide(crypto.randomUUID()), decide(crypto.randomUUID())]);
    expect(together.map((r) => r.status).sort()).toEqual(expect.arrayContaining([200]));
    expect(together.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    const key = crypto.randomUUID();
    expect((await decide(key)).status).toBe(200);
    expect((await decide(key)).status).toBe(200);
    // A mesma decisão com outra chave devolve o cartão já aprovado, sem novo envio.
    expect((await decide(crypto.randomUUID())).status).toBe(200);
    const rows = await client.query<{ id: string; recipients: string[]; body: string }>(
      "SELECT id, recipients, body FROM mail_outbox WHERE draft_id = $1",
      [draftId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      recipients: ["cliente@empresa.test", "ana@parceiro.test"],
      body: "Texto revisado",
    });

    const queue = outbox();
    await queue.tick();
    await queue.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.mail).toMatchObject({ subject: "Proposta", text: "Texto revisado" });
  });

  test("rascunho de e-mail sem canSend, sem conta ou com endereço inválido é recusado", async () => {
    const { bot, accountId, turn } = await setup({ canSend: false });
    const draft = (args: Record<string, unknown>) =>
      createToolGateway({ sql: client }).evaluate({
        botId: bot,
        runId: turn.runId,
        sessionId: turn.sessionId,
        callId: crypto.randomUUID(),
        name: "draft.create",
        args: { channelKind: "email", target: "cliente@empresa.test", body: "Oi", ...args },
      });
    expect((await draft({ accountId })).status).not.toBe("allowed");
    await client.query("UPDATE mail_bot_access SET can_send = true WHERE account_id = $1", [accountId]);
    expect((await draft({})).status).not.toBe("allowed");
    expect((await draft({ accountId, target: "Cliente <cliente@empresa.test>" })).status).not.toBe("allowed");
    expect((await draft({ accountId })).status).toBe("allowed");
  });
});

describe("falhas", () => {
  test("envio incerto (conversa caiu depois do DATA) fica failed/uncertain e nunca repete", async () => {
    const { accountId, turn } = await setup();
    const { id } = await enqueue(turn, accountId);
    failure = () => new Error("socket hang up");
    const queue = outbox();
    await queue.tick();
    failure = undefined;
    now = new Date(now.getTime() + 3_600_000);
    await queue.tick();
    expect(sent).toHaveLength(0);
    expect(await row(id)).toMatchObject({ state: "failed", error_code: "uncertain", attempts: 1 });
  });

  test("recuperação: linha presa em sending vira failed/uncertain sem reenviar", async () => {
    const { accountId, turn } = await setup();
    const { id } = await enqueue(turn, accountId);
    await client.query("UPDATE mail_outbox SET state = 'sending', attempts = 1 WHERE id = $1", [id]);
    const queue = outbox();
    expect(await queue.recover()).toBe(1);
    await queue.tick();
    expect(sent).toHaveLength(0);
    expect(await row(id)).toMatchObject({ state: "failed", error_code: "uncertain" });
  });

  test("4xx volta para a fila com espera e sai depois; 5xx falha sem repetir", async () => {
    const { accountId, turn } = await setup();
    const deferred = await enqueue(turn, accountId, "c-4xx");
    failure = () => new MailSendError("deferred", "no");
    const queue = outbox();
    await queue.tick();
    expect(await row(deferred.id)).toMatchObject({ state: "queued", error_code: "deferred", attempts: 1 });
    failure = undefined;
    // Antes da espera, nada sai.
    expect(await queue.tick()).toBe(0);
    now = new Date(now.getTime() + 60_000);
    await queue.tick();
    expect(sent).toHaveLength(1);
    expect(await row(deferred.id)).toMatchObject({ state: "sent", attempts: 2 });

    const rejected = await enqueue(turn, accountId, "c-5xx");
    failure = () => new MailSendError("rejected", "no");
    await queue.tick();
    failure = undefined;
    now = new Date(now.getTime() + 3_600_000);
    await queue.tick();
    expect(sent).toHaveLength(1);
    expect(await row(rejected.id)).toMatchObject({ state: "failed", error_code: "rejected", attempts: 1 });
  });

  test("tentativas esgotadas param em failed", async () => {
    const { accountId, turn } = await setup();
    const { id } = await enqueue(turn, accountId);
    failure = () => new MailSendError("unreachable", "no");
    const queue = outbox();
    for (let i = 0; i < 5; i++) {
      await queue.tick();
      now = new Date(now.getTime() + 600_000);
    }
    expect(await row(id)).toMatchObject({ state: "failed", error_code: "unreachable", attempts: 3 });
  });

  test("Vault fora do ar: nada sai e a linha volta para a fila", async () => {
    const { accountId, turn } = await setup();
    const { id } = await enqueue(turn, accountId);
    vault.state.down = true;
    const queue = outbox();
    await queue.tick();
    expect(sent).toHaveLength(0);
    expect(await row(id)).toMatchObject({ state: "queued", error_code: "vault_unavailable" });
    vault.state.down = false;
    now = new Date(now.getTime() + 60_000);
    await queue.tick();
    expect(sent).toHaveLength(1);
  });

  test("acesso revogado, vínculo removido ou conta desligada antes do envio: failed com o motivo e nada sai", async () => {
    const logs = captureLogs();
    try {
      const cases: [string, (bot: string, account: string) => Promise<unknown>][] = [
        [
          "send_not_allowed",
          (bot) => client.query("UPDATE mail_bot_access SET can_send = false WHERE bot_id = $1", [bot]),
        ],
        [
          "bot_not_in_project",
          (bot) => client.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1", [bot]),
        ],
        [
          "account_disabled",
          (_bot, account) => client.query("UPDATE mail_account SET state = 'disabled' WHERE id = $1", [account]),
        ],
        [
          "bot_not_in_project",
          (_bot, account) => client.query("UPDATE mail_account SET removed_at = now() WHERE id = $1", [account]),
        ],
      ];
      const queue = outbox();
      for (const [code, revoke] of cases) {
        const { bot, accountId, turn } = await setup();
        const { id } = await enqueue(turn, accountId);
        await revoke(bot, accountId);
        await queue.tick();
        expect(await row(id)).toMatchObject({ state: "failed", error_code: code });
      }
      expect(sent).toHaveLength(0);
      const audit = await client.query<{ action: string; purpose: string }>(
        "SELECT action, purpose FROM audit_log WHERE workspace_id = $1 AND action LIKE 'mail.message.%'",
        [ws],
      );
      expect(audit.some((a) => a.action === "mail.message.cancelled" && a.purpose === "outbox.send_not_allowed")).toBe(
        true,
      );
      const everything = JSON.stringify([
        await client.query("SELECT * FROM audit_log"),
        await client.query("SELECT * FROM workspace_event"),
        logs.lines,
      ]);
      expect(everything).not.toContain(PASSWORD);
      expect(everything).not.toContain("cliente@empresa.test");
      expect((await verifyAuditChain(client, ws)).ok).toBe(true);
    } finally {
      logs.restore();
    }
  });
});
