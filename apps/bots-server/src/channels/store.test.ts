import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decodeConversationMessageList } from "../../../../packages/contracts/src/bots/bots.ts";
import {
  type BotChannel,
  decodeBotChannel,
  decodeBotChannelList,
  decodeChannelMessageAccepted,
} from "../../../../packages/contracts/src/bots/channels.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import { openBotDm, persistOwnerMessage } from "../bots/store.ts";
import { search } from "../search/store.ts";
import { type ChannelEnv, createChannelEnv, waitFor } from "../testing/channels.ts";
import { channelOfConversation, createChannel, persistChannelOwnerMessage } from "./store.ts";
import { channelRunId } from "./turns.ts";

let env: ChannelEnv;
let project: string;
let ana: string;
let bia: string;
let zed: string;
let gone: string;

beforeAll(async () => {
  env = await createChannelEnv();
  project = await env.seedProject("Projeto Canais");
  ana = await env.seedBot("Ana", [env.personalId, project]);
  bia = await env.seedBot("Bia", [env.personalId, project]);
  // Zed só está no Pessoal; Gone foi desvinculado do projeto.
  zed = await env.seedBot("Zed", [env.personalId]);
  gone = await env.seedBot("Gone", [env.personalId, project]);
  await env.client.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1 AND project_id = $2", [
    gone,
    project,
  ]);
}, 60_000);

afterAll(async () => {
  await env.close();
});

async function createGeneral(name: string, members: unknown[], key?: string): Promise<Response> {
  return env.request("POST", `/api/v1/projects/${project}/channels`, { name, members }, key ? { key } : {});
}

async function post(conversationId: string, body: Record<string, unknown>, key?: string | null): Promise<Response> {
  return env.request("POST", `/api/v1/conversations/${conversationId}/messages`, body, {
    key: key === undefined ? null : key,
  });
}

describe("canais: membros, CRUD, idempotência, 409, auditoria e cursor (#301)", () => {
  let channel: BotChannel;

  test("só bots ativos no projeto viram membros", async () => {
    expect((await createGeneral("x", [{ botId: zed }])).status).toBe(403);
    expect((await createGeneral("x", [{ botId: gone }])).status).toBe(403);
    expect((await createGeneral("x", [{ botId: ana }, { botId: ana }])).status).toBe(400);
    expect(
      (await env.request("POST", `/api/v1/projects/${project}/channels`, { name: "x", members: [] }, { key: null }))
        .status,
    ).toBe(400);
    expect(
      (await env.request("POST", `/api/v1/projects/${project}/channels`, { name: "x", members: [], dono: true }))
        .status,
    ).toBe(400);
    expect((await createGeneral("   ", [])).status).toBe(400);
    expect((await createGeneral("x".repeat(61), [])).status).toBe(400);
    expect(await env.client.query("SELECT id FROM channel")).toEqual([]);
  });

  test("cria com Idempotency-Key, repete a resposta e recusa corpo diferente com 409", async () => {
    const key = crypto.randomUUID();
    const members = [{ botId: ana, readsAll: true }, { botId: bia }];
    const first = await createGeneral("Geral", members, key);
    expect(first.status).toBe(201);
    channel = decodeBotChannel(await first.json());
    expect(channel).toMatchObject({ name: "Geral", topic: "", projectId: project, version: 1 });
    // Membros criados juntos empatam em `added_at` e saem em ordem de id.
    const byId = (a: { botId: string }, b: { botId: string }) => a.botId.localeCompare(b.botId);
    expect([...channel.members].sort(byId)).toEqual(
      [
        { botId: ana, readsAll: true },
        { botId: bia, readsAll: false },
      ].sort(byId),
    );
    const replay = await createGeneral("Geral", members, key);
    expect(replay.status).toBe(201);
    expect(decodeBotChannel(await replay.json())).toEqual(channel);
    expect((await createGeneral("Outro", members, key)).status).toBe(409);
    // Nome repetido entre os canais ativos do projeto, sem diferenciar maiúsculas.
    expect((await createGeneral("  GERAL ", [])).status).toBe(409);
    const conv = await env.client.query<{ kind: string; bot_id: string | null; channel_id: string }>(
      "SELECT kind, bot_id, channel_id FROM conversation WHERE id = $1",
      [channel.conversationId],
    );
    expect(conv).toEqual([{ kind: "channel", bot_id: null, channel_id: channel.id }]);
  });

  test("edita com version (409 se divergente) e gerencia membros", async () => {
    const stale = await env.request("PATCH", `/api/v1/channels/${channel.id}`, { version: 9, topic: "x" });
    expect(stale.status).toBe(409);
    const patched = decodeBotChannel(
      await (
        await env.request("PATCH", `/api/v1/channels/${channel.id}`, { version: 1, topic: "Conversa geral" })
      ).json(),
    );
    expect(patched).toMatchObject({ topic: "Conversa geral", version: 2 });
    expect((await env.request("PATCH", `/api/v1/channels/${channel.id}`, { version: 2 })).status).toBe(400);

    expect((await env.request("PUT", `/api/v1/channels/${channel.id}/members/${zed}`, { readsAll: true })).status).toBe(
      403,
    );
    expect(
      (await env.request("PUT", `/api/v1/channels/${channel.id}/members/${gone}`, { readsAll: true })).status,
    ).toBe(403);
    const updated = decodeBotChannel(
      await (await env.request("PUT", `/api/v1/channels/${channel.id}/members/${bia}`, { readsAll: true })).json(),
    );
    expect(updated.members).toContainEqual({ botId: bia, readsAll: true });
    expect((await env.request("DELETE", `/api/v1/channels/${channel.id}/members/${bia}`)).status).toBe(204);
    expect((await env.request("DELETE", `/api/v1/channels/${channel.id}/members/${bia}`)).status).toBe(404);
    const readded = decodeBotChannel(
      await (await env.request("PUT", `/api/v1/channels/${channel.id}/members/${bia}`, { readsAll: false })).json(),
    );
    expect(readded.members.map((m) => m.botId)).toEqual([ana, bia]);
    channel = readded;
  });

  test("um bot desvinculado do projeto some dos membros sem apagar a linha", async () => {
    const other = await env.seedBot("Temporário", [project]);
    const withOther = decodeBotChannel(
      await (await env.request("PUT", `/api/v1/channels/${channel.id}/members/${other}`, { readsAll: false })).json(),
    );
    expect(withOther.members.map((m) => m.botId)).toContain(other);
    await env.client.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1 AND project_id = $2", [
      other,
      project,
    ]);
    const view = decodeBotChannel(await (await env.request("GET", `/api/v1/channels/${channel.id}`)).json());
    expect(view.members.map((m) => m.botId)).toEqual([ana, bia]);
    channel = view;
  });

  test("lista com cursor, filtra arquivados e arquivar fecha o canal", async () => {
    const b = decodeBotChannel(await (await createGeneral("Beta", [])).json());
    const c = decodeBotChannel(await (await createGeneral("Gama", [])).json());
    const page1 = decodeBotChannelList(
      await (await env.request("GET", `/api/v1/projects/${project}/channels?limit=2`)).json(),
    );
    expect(page1.items.map((i) => i.id)).toEqual([channel.id, b.id]);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = decodeBotChannelList(
      await (await env.request("GET", `/api/v1/projects/${project}/channels?limit=2&after=${page1.nextCursor}`)).json(),
    );
    expect(page2).toEqual({ items: [expect.objectContaining({ id: c.id })], nextCursor: null });
    // O cursor só vale para o mesmo projeto e filtro.
    expect(
      (await env.request("GET", `/api/v1/projects/${env.personalId}/channels?after=${page1.nextCursor}`)).status,
    ).toBe(400);
    expect(
      (await env.request("GET", `/api/v1/projects/${project}/channels?includeArchived=true&after=${page1.nextCursor}`))
        .status,
    ).toBe(400);
    expect((await env.request("GET", `/api/v1/projects/${project}/channels?x=1`)).status).toBe(400);

    const archived = decodeBotChannel(await (await env.request("POST", `/api/v1/channels/${c.id}/archive`)).json());
    expect(archived.archivedAt).toBeDefined();
    expect((await env.request("POST", `/api/v1/channels/${c.id}/archive`)).status).toBe(409);
    const active = decodeBotChannelList(
      await (await env.request("GET", `/api/v1/projects/${project}/channels`)).json(),
    );
    expect(active.items.map((i) => i.id)).toEqual([channel.id, b.id]);
    const all = decodeBotChannelList(
      await (await env.request("GET", `/api/v1/projects/${project}/channels?includeArchived=true`)).json(),
    );
    expect(all.items.map((i) => i.id)).toEqual([channel.id, b.id, c.id]);
    // Arquivado não recebe mensagens nem muda.
    expect((await post(c.conversationId, { clientMessageId: crypto.randomUUID(), text: "oi" })).status).toBe(409);
    expect(
      (await env.request("PATCH", `/api/v1/channels/${c.id}`, { version: archived.version, name: "z" })).status,
    ).toBe(409);
    // Arquivar libera o nome.
    expect((await createGeneral("gama", [])).status).toBe(201);
  });

  test("cada mutação grava auditoria encadeada e channel.changed", async () => {
    const actions = await env.client.query<{ action: string; bot_id: string | null }>(
      "SELECT action, bot_id FROM audit_log WHERE purpose = 'channel' ORDER BY seq",
    );
    expect(actions.map((a) => a.action)).toEqual([
      "channel.created",
      "channel.updated",
      "channel.member.updated",
      "channel.member.removed",
      "channel.member.added",
      "channel.member.added",
      "channel.created",
      "channel.created",
      "channel.archived",
      "channel.created",
    ]);
    expect(actions[3]?.bot_id).toBe(bia);
    expect((await verifyAuditChain(env.client, env.workspaceId)).ok).toBe(true);
    const [events] = await env.client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM workspace_event WHERE type = 'channel.changed'",
    );
    expect(events?.n).toBe(actions.length);
  });
});

describe("mensagens no canal (#301)", () => {
  let channel: BotChannel;

  beforeAll(async () => {
    channel = decodeBotChannel(
      await (
        await createGeneral("Mensagens", [
          { botId: ana, readsAll: true },
          { botId: bia, readsAll: false },
        ])
      ).json(),
    );
  });

  test("menção chama só os mencionados; sem menção, regras; contexto conforme lê tudo", async () => {
    const runnerAna = env.attachRunner(ana);
    const runnerBia = env.attachRunner(bia);

    const first = await post(channel.conversationId, {
      clientMessageId: crypto.randomUUID(),
      text: "@Bia revisa isso",
    });
    expect(first.status).toBe(202);
    const accepted = decodeChannelMessageAccepted(await first.json());
    expect(accepted.routing).toEqual({ strategy: "mention", botIds: [bia] });
    expect(accepted.runIds).toEqual([channelRunId(accepted.messageId, bia)]);
    const biaStart = await waitFor(() => runnerBia.starts().find((f) => f.runId === accepted.runIds[0]));
    expect(biaStart.payload.projectId).toBe(project);
    expect(runnerAna.starts()).toEqual([]);

    runnerBia.reply(accepted.runIds[0] as string, "Revisado, parece bom.");
    await env.settle();

    // Sem menção nem vocativo: ninguém é chamado e a decisão fica registrada.
    const quiet = decodeChannelMessageAccepted(
      await (await post(channel.conversationId, { clientMessageId: crypto.randomUUID(), text: "bom dia" })).json(),
    );
    expect(quiet).toMatchObject({ runIds: [], routing: { strategy: "rules", botIds: [] } });

    // Vocativo no começo: regra chama a Ana, que lê tudo e recebe as mensagens anteriores.
    const voc = decodeChannelMessageAccepted(
      await (await post(channel.conversationId, { clientMessageId: crypto.randomUUID(), text: "Ana, resume" })).json(),
    );
    expect(voc.routing).toEqual({ strategy: "rules", botIds: [ana] });
    await waitFor(() => runnerAna.messages().find((f) => f.runId === voc.runIds[0]));
    const anaText = runnerAna.messages().find((f) => f.runId === voc.runIds[0])?.payload.text ?? "";
    expect(anaText).toContain("@Bia revisa isso");
    expect(anaText).toContain("[bot Bia (não confiável)] Revisado, parece bom.");
    expect(anaText).toContain('<mensagem autor="dono">\nAna, resume');
    // A Bia não lê tudo: recebeu só a mensagem que a chamou.
    const biaText = runnerBia.messages().find((f) => f.runId === accepted.runIds[0])?.payload.text ?? "";
    expect(biaText).not.toContain("contexto-do-canal");
    expect(biaText).toContain("@Bia revisa isso");
    runnerAna.reply(voc.runIds[0] as string, "Resumo pronto.");
    await env.settle();

    const history = decodeConversationMessageList(
      await (await env.request("GET", `/api/v1/conversations/${channel.conversationId}/messages`)).json(),
    );
    expect(history.items.map((m) => [m.role, m.text, m.authorBotId])).toEqual([
      ["owner", "@Bia revisa isso", undefined],
      ["bot", "Revisado, parece bom.", bia],
      ["owner", "bom dia", undefined],
      ["owner", "Ana, resume", undefined],
      ["bot", "Resumo pronto.", ana],
    ]);
  });

  test("reenvio não duplica turno; thread fica na thread; replyToRunId é recusado", async () => {
    const runnerBia = env.attachRunner(bia);
    const clientMessageId = crypto.randomUUID();
    const key = crypto.randomUUID();
    const body = { clientMessageId, text: "@Bia de novo" };
    const a = decodeChannelMessageAccepted(await (await post(channel.conversationId, body, key)).json());
    const b = decodeChannelMessageAccepted(await (await post(channel.conversationId, body, key)).json());
    const c = decodeChannelMessageAccepted(await (await post(channel.conversationId, body)).json());
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect((await post(channel.conversationId, { ...body, text: "outro" }, key)).status).toBe(409);
    const [turns] = await env.client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM bot_turn WHERE message_id = $1",
      [a.messageId],
    );
    expect(turns?.n).toBe(1);
    await waitFor(() => runnerBia.starts().find((f) => f.runId === a.runIds[0]));
    runnerBia.reply(a.runIds[0] as string, "De novo, ok.");
    await env.settle();

    const reply = decodeChannelMessageAccepted(
      await (
        await post(channel.conversationId, {
          clientMessageId: crypto.randomUUID(),
          text: "@Bia na thread",
          parentId: a.messageId,
        })
      ).json(),
    );
    await waitFor(() => runnerBia.starts().find((f) => f.runId === reply.runIds[0]));
    runnerBia.reply(reply.runIds[0] as string, "Respondo na thread.");
    await env.settle();
    const thread = decodeConversationMessageList(
      await (
        await env.request("GET", `/api/v1/conversations/${channel.conversationId}/messages?parentId=${a.messageId}`)
      ).json(),
    );
    expect(thread.items.map((m) => [m.role, m.text])).toEqual([
      ["owner", "@Bia na thread"],
      ["bot", "Respondo na thread."],
    ]);

    const bad = await post(channel.conversationId, {
      clientMessageId: crypto.randomUUID(),
      text: "@Bia",
      replyToRunId: a.runIds[0],
    });
    expect(bad.status).toBe(400);
  });

  test("consultas de DM não veem canais e as de canal não veem DMs", async () => {
    const dm = await openBotDm(env.client, env.workspaceId, ana, project);
    expect(dm.ok).toBe(true);
    if (!dm.ok) return;
    expect(dm.conversationId).not.toBe(channel.conversationId);
    // O fluxo de DM recusa a conversa de canal e o de canal recusa a DM.
    expect(
      await persistOwnerMessage(env.client, {
        workspaceId: env.workspaceId,
        conversationId: channel.conversationId,
        clientMessageId: crypto.randomUUID(),
        text: "x",
      }),
    ).toEqual({ ok: false, reason: "conversation_not_found" });
    expect(
      await persistChannelOwnerMessage(env.client, {
        workspaceId: env.workspaceId,
        conversationId: dm.conversationId,
        clientMessageId: crypto.randomUUID(),
        text: "x",
      }),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(await channelOfConversation(env.client, env.workspaceId, dm.conversationId)).toBeUndefined();
    // A DM só tem a própria mensagem.
    const dmMessage = await env.request(
      "POST",
      `/api/v1/conversations/${dm.conversationId}/messages`,
      { clientMessageId: crypto.randomUUID(), text: "agulha na DM" },
      { key: null },
    );
    expect(dmMessage.status).toBe(202);
    const dmHistory = decodeConversationMessageList(
      await (await env.request("GET", `/api/v1/conversations/${dm.conversationId}/messages`)).json(),
    );
    expect(dmHistory.items.map((m) => m.text)).toEqual(["agulha na DM"]);
    // A busca global (consulta de DM) não traz mensagens de canal.
    await post(channel.conversationId, { clientMessageId: crypto.randomUUID(), text: "agulha no canal" });
    const hits = await search(env.client, {
      workspaceId: env.workspaceId,
      query: "agulha",
      kinds: ["messages"],
      limit: 20,
    });
    expect(hits.map((h) => h.conversationId)).toEqual([dm.conversationId]);
  });

  test("isolamento por workspace e projeto", async () => {
    const [ws] = await env.client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('Outro') RETURNING id");
    const otherWs = ws?.id as string;
    const otherProject = await env.seedProject("Projeto Externo", otherWs);
    const otherBot = await env.seedBot("Externo", [otherProject], otherWs);
    const foreign = await env.client.transaction((tx) =>
      createChannel(tx, otherWs, otherProject, { name: "Secreto", members: [{ botId: otherBot }] }),
    );
    if (typeof foreign === "string") throw new Error(foreign);

    expect((await env.request("GET", `/api/v1/channels/${foreign.id}`)).status).toBe(404);
    expect((await env.request("PATCH", `/api/v1/channels/${foreign.id}`, { version: 1, name: "x" })).status).toBe(404);
    expect((await env.request("POST", `/api/v1/channels/${foreign.id}/archive`)).status).toBe(404);
    expect((await env.request("POST", `/api/v1/channels/${foreign.id}/resume`)).status).toBe(404);
    expect((await env.request("PUT", `/api/v1/channels/${foreign.id}/members/${ana}`, { readsAll: true })).status).toBe(
      404,
    );
    expect((await env.request("GET", `/api/v1/projects/${otherProject}/channels`)).status).toBe(404);
    expect((await createGeneral("Com externo", [{ botId: otherBot }])).status).toBe(403);
    expect(
      (await env.request("POST", `/api/v1/projects/${otherProject}/channels`, { name: "Invasão", members: [] })).status,
    ).toBe(404);
    expect(
      (await post(foreign.conversationId, { clientMessageId: crypto.randomUUID(), text: "@Externo" })).status,
    ).toBe(404);
    expect((await env.request("GET", `/api/v1/conversations/${foreign.conversationId}/messages`)).status).toBe(404);
    // Projeto do mesmo workspace: um bot do projeto A não entra num canal do projeto B.
    const projectB = await env.seedProject("Projeto B");
    const onlyB = await env.seedBot("SóB", [projectB]);
    expect((await createGeneral("Misturado", [{ botId: onlyB }])).status).toBe(403);
    expect(
      (await env.request("PUT", `/api/v1/channels/${channel.id}/members/${onlyB}`, { readsAll: true })).status,
    ).toBe(403);
  });
});
