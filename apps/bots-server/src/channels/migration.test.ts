import { expect, test } from "bun:test";
import { openBotDm } from "../bots/store.ts";
import { loadMigrations, migrate } from "../db/migrate.ts";
import { search } from "../search/store.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { createChannel } from "./store.ts";

const TIMEOUT = 60_000;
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

/**
 * Consultas de DM da imagem anterior (antes da #301), copiadas como estavam: com uma conversa de canal no banco, nenhuma
 * delas pode vê-la nem quebrar.
 */
const PREVIOUS_IMAGE = {
  /** `persistOwnerMessage`: escopo da conversa. */
  dmScope: `SELECT c.id AS conversation_id, c.bot_id, c.project_id, b.name AS bot_name
              FROM conversation c
              JOIN bot b ON b.workspace_id = c.workspace_id AND b.id = c.bot_id
              JOIN project p ON p.workspace_id = c.workspace_id AND p.id = c.project_id
             WHERE c.workspace_id = $1 AND c.id = $2`,
  /** `openBotDm`: DM existente do bot no projeto. */
  dmByBot: "SELECT id FROM conversation WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3",
  /** `listConversationMessages`: colunas antigas, sem `author_bot_id`. */
  messages: `SELECT id, conversation_id, parent_id, role, text, run_id, source, untrusted, created_at
               FROM message WHERE workspace_id = $1 AND conversation_id = $2 ORDER BY created_at ASC, id ASC`,
  /** `ade-suggestions`: conversa ativa do bot. */
  adeConversation: `SELECT id FROM conversation JOIN bot_project USING (workspace_id, bot_id, project_id)
                     WHERE workspace_id=$1 AND id=$2 AND removed_at IS NULL`,
  /** `routines/store.ts`: DM do bot no projeto. */
  routineDm: `SELECT c.id FROM conversation c JOIN bot_project bp USING(workspace_id,bot_id,project_id)
               WHERE c.workspace_id=$1 AND c.id=$2`,
};

test(
  "0024_canais é aditiva e a imagem anterior convive com linhas de canal (bot_id nulo)",
  async () => {
    const { client } = await createPgliteClient();
    try {
      const all = loadMigrations();
      const previous = all.filter((m) => m.id !== "0024_canais");
      expect(previous).toHaveLength(all.length - 1);
      await migrate(client, previous);

      // Dados da imagem anterior: workspace, projeto, bot, DM e mensagem, inseridos como ela insere.
      const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('w') RETURNING id");
      const workspaceId = ws?.id as string;
      const [proj] = await client.query<{ id: string }>(
        "INSERT INTO project (workspace_id, name) VALUES ($1, 'p') RETURNING id",
        [workspaceId],
      );
      const projectId = proj?.id as string;
      const [bot] = await client.query<{ id: string }>(
        `INSERT INTO bot (workspace_id, name, face, brain)
         VALUES ($1, 'Ana', '{"color":"blue","accessory":"none"}', '{"kind":"claude","model":"m"}') RETURNING id`,
        [workspaceId],
      );
      const botId = bot?.id as string;
      await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
        workspaceId,
        botId,
        projectId,
      ]);
      const [dm] = await client.query<{ id: string }>(
        "INSERT INTO conversation (workspace_id, kind, bot_id, project_id) VALUES ($1, 'dm', $2, $3) RETURNING id",
        [workspaceId, botId, projectId],
      );
      const dmId = dm?.id as string;
      await client.query(
        "INSERT INTO message (workspace_id, conversation_id, role, text) VALUES ($1, $2, 'owner', 'agulha na DM')",
        [workspaceId, dmId],
      );

      expect(await migrate(client, all)).toEqual(["0024_canais"]);

      // Canal novo, com mensagem de bot.
      const channel = await client.transaction((tx) =>
        createChannel(tx, workspaceId, projectId, { name: "Geral", members: [{ botId }] }),
      );
      if (typeof channel === "string") throw new Error(channel);
      await client.query(
        `INSERT INTO message (workspace_id, conversation_id, role, text, author_bot_id)
         VALUES ($1, $2, 'bot', 'agulha no canal', $3)`,
        [workspaceId, channel.conversationId, botId],
      );

      // CHECK de kind com bot_id e channel_id.
      const insert = (kind: string, bot: string | null, channelId: string | null) =>
        client.query(
          "INSERT INTO conversation (workspace_id, kind, bot_id, project_id, channel_id) VALUES ($1, $2, $3, $4, $5)",
          [workspaceId, kind, bot, projectId, channelId],
        );
      expect(await sqlState(insert("channel", botId, channel.id))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insert("dm", null, null))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insert("dm", botId, channel.id))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insert("group", null, channel.id))).toBe(CHECK_VIOLATION);
      // O único de DM continua: a segunda DM do mesmo bot no projeto é recusada.
      expect(await sqlState(insert("dm", botId, null))).toBe("23505");
      // Decisão do roteador: no máximo 4 bots.
      const [msg] = await client.query<{ id: string }>("SELECT id FROM message WHERE conversation_id = $1", [
        channel.conversationId,
      ]);
      const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
      expect(
        await sqlState(
          client.query(
            `INSERT INTO router_decision (workspace_id, channel_id, conversation_id, message_id, strategy, bot_ids)
             VALUES ($1, $2, $3, $4, 'mention', $5::uuid[])`,
            [workspaceId, channel.id, channel.conversationId, msg?.id, ids],
          ),
        ),
      ).toBe(CHECK_VIOLATION);

      // Rollback para a imagem anterior: a migração mais nova é tolerada e nada quebra.
      expect(await migrate(client, previous)).toEqual([]);
      expect(await client.query(PREVIOUS_IMAGE.dmScope, [workspaceId, channel.conversationId])).toEqual([]);
      expect(await client.query(PREVIOUS_IMAGE.dmScope, [workspaceId, dmId])).toHaveLength(1);
      expect(await client.query(PREVIOUS_IMAGE.dmByBot, [workspaceId, botId, projectId])).toEqual([{ id: dmId }]);
      expect(await client.query(PREVIOUS_IMAGE.adeConversation, [workspaceId, channel.conversationId])).toEqual([]);
      expect(await client.query(PREVIOUS_IMAGE.routineDm, [workspaceId, channel.conversationId])).toEqual([]);
      const dmMessages = await client.query<{ text: string }>(PREVIOUS_IMAGE.messages, [workspaceId, dmId]);
      expect(dmMessages.map((m) => m.text)).toEqual(["agulha na DM"]);
      // A imagem anterior ainda abre a DM (idempotente) e grava mensagens sem a coluna nova.
      const reopened = await openBotDm(client, workspaceId, botId, projectId);
      expect(reopened).toMatchObject({ ok: true, conversationId: dmId, created: false });
      await client.query(
        "INSERT INTO message (workspace_id, conversation_id, role, text) VALUES ($1, $2, 'bot', 'resposta antiga')",
        [workspaceId, dmId],
      );
      const hits = await search(client, { workspaceId, query: "agulha", kinds: ["messages"], limit: 10 });
      expect(hits.map((h) => h.conversationId)).toEqual([dmId]);

      // Voltar para a imagem atual não reaplica nada.
      expect(await migrate(client, all)).toEqual([]);
    } finally {
      await client.close();
    }
  },
  TIMEOUT,
);
