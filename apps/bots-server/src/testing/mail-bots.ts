// Sementes dos testes das ferramentas de e-mail dos bots (#287): bot, projeto, turno, conta de e-mail com a senha num
// Vault falso, acesso do bot e escopo de destinatários. Valores sintéticos, domínios `.test`.
import type { SqlClient } from "../db/client.ts";
import type { VaultSocket } from "../vault/client.ts";

/** Vault falso: o banco guarda só um envelope aleatório; `down` simula o Vault fora do ar. */
export function fakeVault(password: string) {
  const state = { down: false, opened: 0 };
  const socket: VaultSocket = async (op, _id, _type, data) => {
    if (state.down) throw new Error("vault fora do ar");
    if (op === "seal") return crypto.randomUUID();
    state.opened += 1;
    if (!data) throw new Error("aad");
    return password;
  };
  return { socket, state };
}

export interface MailTurn {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly botId: string;
  readonly conversationId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly messageId: string;
}

export async function seedWorkspace(client: SqlClient, label: string) {
  const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ($1) RETURNING id", [label]);
  if (!ws) throw new Error("workspace");
  return ws.id;
}

export async function seedProject(client: SqlClient, workspaceId: string, name: string) {
  const [p] = await client.query<{ id: string }>(
    "INSERT INTO project (workspace_id, name, personal) VALUES ($1, $2, false) RETURNING id",
    [workspaceId, name],
  );
  if (!p) throw new Error("project");
  return p.id;
}

export async function seedBot(client: SqlClient, workspaceId: string, projects: readonly string[]) {
  const [b] = await client.query<{ id: string }>(
    `INSERT INTO bot (workspace_id, name, face, brain)
     VALUES ($1, $2, '{"color":"blue","accessory":"none"}'::jsonb, '{"kind":"claude","model":"claude-sonnet-5-5"}'::jsonb)
     RETURNING id`,
    [workspaceId, `bot-${crypto.randomUUID().slice(0, 8)}`],
  );
  if (!b) throw new Error("bot");
  for (const project of projects)
    await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
      workspaceId,
      b.id,
      project,
    ]);
  return b.id;
}

/** Um turno do bot no projeto, com a origem da mensagem (`email` + `untrusted` simula disparo por e-mail). */
export async function seedTurn(
  client: SqlClient,
  scope: { workspaceId: string; projectId: string; botId: string },
  origin: { source?: string | null; untrusted?: boolean } = {},
): Promise<MailTurn> {
  const { workspaceId, projectId, botId } = scope;
  const [conv] = await client.query<{ id: string }>(
    "INSERT INTO conversation (workspace_id, bot_id, project_id) VALUES ($1, $2, $3) RETURNING id",
    [workspaceId, botId, projectId],
  );
  if (!conv) throw new Error("conversation");
  const [sess] = await client.query<{ id: string }>(
    `INSERT INTO bot_session (workspace_id, bot_id, project_id, conversation_id, slot, brain_kind)
     VALUES ($1, $2, $3, $4, 0, 'claude') RETURNING id`,
    [workspaceId, botId, projectId, conv.id],
  );
  if (!sess) throw new Error("session");
  const runId = crypto.randomUUID();
  const [msg] = await client.query<{ id: string }>(
    `INSERT INTO message (workspace_id, conversation_id, role, text, run_id, source, untrusted)
     VALUES ($1, $2, 'owner', 'pedido', $3, $4, $5) RETURNING id`,
    [workspaceId, conv.id, runId, origin.source ?? null, origin.untrusted ?? false],
  );
  if (!msg) throw new Error("message");
  await client.query(
    `INSERT INTO bot_turn (workspace_id, bot_id, project_id, conversation_id, run_id, message_id, slot, session_id, state)
     VALUES ($1, $2, $3, $4, $5, $6, 0, $7, 'running')`,
    [workspaceId, botId, projectId, conv.id, runId, msg.id, sess.id],
  );
  return { workspaceId, projectId, botId, conversationId: conv.id, sessionId: sess.id, runId, messageId: msg.id };
}

/** Conta de e-mail do projeto (estado `ok`) com a senha no Vault, concedida ao projeto. */
export async function seedMailAccount(
  client: SqlClient,
  workspaceId: string,
  projectId: string,
  options: { address?: string; state?: string } = {},
) {
  const secretId = crypto.randomUUID();
  await client.query(
    `INSERT INTO vault_secret (id, workspace_id, name, type, ciphertext, purpose)
     VALUES ($1, $2, $3, 'custom', $4, 'connector')`,
    [secretId, workspaceId, `senha ${secretId.slice(0, 8)}`, crypto.randomUUID()],
  );
  await client.query(
    "INSERT INTO vault_grant (workspace_id, secret_id, purpose, project_id) VALUES ($1, $2, 'connector', $3)",
    [workspaceId, secretId, projectId],
  );
  const [account] = await client.query<{ id: string }>(
    `INSERT INTO mail_account (workspace_id, project_id, label, address, imap_host, smtp_host, smtp_port, username,
                               secret_id, state)
     VALUES ($1, $2, 'Caixa', $3, 'imap.servico.com', 'smtp.servico.com', 465, 'dono', $4, $5) RETURNING id`,
    [
      workspaceId,
      projectId,
      options.address ?? `caixa.${crypto.randomUUID().slice(0, 8)}@servico.test`,
      secretId,
      options.state ?? "ok",
    ],
  );
  if (!account) throw new Error("mail_account");
  return { accountId: account.id, secretId };
}

/** Acesso do bot à conta e os destinatários permitidos (endereço ou `@dominio`). */
export async function grantMail(
  client: SqlClient,
  input: {
    workspaceId: string;
    accountId: string;
    botId: string;
    projectId: string;
    canRead?: boolean;
    canSend?: boolean;
    recipients?: readonly string[];
  },
) {
  await client.query(
    `INSERT INTO mail_bot_access (workspace_id, account_id, bot_id, project_id, can_read, can_send)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (workspace_id, account_id, bot_id) DO UPDATE SET can_read = $5, can_send = $6`,
    [input.workspaceId, input.accountId, input.botId, input.projectId, input.canRead ?? false, input.canSend ?? false],
  );
  for (const pattern of input.recipients ?? [])
    await client.query(
      `INSERT INTO mail_recipient_scope (workspace_id, account_id, bot_id, pattern) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [input.workspaceId, input.accountId, input.botId, pattern],
    );
}
