/**
 * Rotas das contas de e-mail e do acesso dos bots (spec M4-02 §Contrato e §Regras de segurança; docs/contracts/
 * bots-rpc.md §M4 · E-mail; issue #286).
 *
 * - Todas exigem dispositivo autenticado. Mutações exigem `Idempotency-Key` UUID e gravam `lockAuditChain` +
 *   `appendAudit` + `mail-account.changed` na mesma transação da mudança. Edições usam `version` (409 se diverge).
 * - A senha nunca passa por aqui: o dono a grava no Vault pelo cartão de chave (`POST /secrets`, finalidade
 *   `connector`, concessão ao projeto) e a conta recebe só o `secretId`, que nunca volta numa resposta.
 * - `POST /mail-accounts/:id/check` abre a senha no Vault numa transação com auditoria (`vault.read`), testa a conexão
 *   fora dela (resolução protegida, IMAP e SMTP com TLS verificado) e grava o resultado se a conta não mudou nesse
 *   meio tempo. A resposta traz só o código curto da falha.
 * - Acesso de bot só com vínculo ativo (`bot_project.removed_at IS NULL`) no projeto da conta: senão, 404.
 */
import { type Context, Hono } from "hono";
import {
  decodeMailAccountCreateRequest,
  decodeMailAccountPatchRequest,
  decodeMailBotAccessPut,
  type MailAccountCheckResult,
  type MailAccountCreateRequest,
  type MailAccountPatchRequest,
  type MailAccountState,
  type MailBotAccessPut,
} from "../../../../packages/contracts/src/bots/mail.ts";
import { type AuditResult, appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { type ErrorCode, fail } from "../http.ts";
import { egressProxyFromEnv } from "../net/guarded-fetch.ts";
import type { VaultSocket } from "../vault/client.ts";
import { createMailChecker, type MailChecker, type MailCheckResult, normalizeMailHost } from "./adapter.ts";
import {
  botActiveInProject,
  getMailAccountRow,
  insertMailAccount,
  listMailAccountRows,
  listMailBotAccess,
  type MailAccountRow,
  mailAccountChanged,
  mailAddressTaken,
  mailProjectExists,
  mailSecretUsable,
  normalizeMailAddress,
  normalizeRecipients,
  openMailPassword,
  putMailBotAccess,
  toMailAccount,
  updateMailAccount,
} from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_CHARS = 16 * 1024;

export interface MailDeps {
  client: SqlClient;
  webOrigin: string | undefined;
  socket: VaultSocket;
  hub?: RealtimeHub;
  /**
   * Teste de conexão. Ausente: o adaptador real, com a saída pelo `EGRESS_SERVER_PROXY` do ambiente (mesma variável
   * de `config.ts`).
   */
  checker?: MailChecker;
}

type Idem = { workspaceId: string; actorKey: string; operation: string; key: string; bodyHash: Uint8Array };

type Outcome =
  | ErrorCode
  | {
      status: 200 | 201 | 204;
      response: Record<string, unknown>;
      action: string;
      target: string;
      purpose: string;
      result?: AuditResult;
      botId?: string;
      /** Conta cujo estado ou acesso mudou (`mail-account.changed`). */
      account?: MailAccountRow;
    };

function parseLimit(raw: string | undefined): number | null {
  const value = raw ?? String(LIST_DEFAULT_LIMIT);
  if (!/^\d{1,3}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= LIST_MAX_LIMIT ? n : null;
}

/** Checagem padrão: adaptador real, saindo pelo `egress-server` quando configurado. */
function defaultChecker(): MailChecker {
  let proxy: string | undefined;
  try {
    proxy = egressProxyFromEnv(process.env.EGRESS_SERVER_PROXY);
  } catch {
    // Valor inválido já derruba a subida em `config.ts`; aqui, sem proxy a checagem de destino continua valendo.
    proxy = undefined;
  }
  return createMailChecker(proxy ? { proxy } : {});
}

export function createMailRoutes(deps: MailDeps) {
  const routes = new Hono<AuthEnv>();
  let checker = deps.checker;
  const check = (account: Parameters<MailChecker>[0]) => {
    checker ??= defaultChecker();
    return checker(account);
  };

  async function deviceFor(c: Context): Promise<DeviceAuth | Response> {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    if (Object.values(c.req.param()).some((id) => !UUID.test(id))) return fail(c, "invalid_input");
    return device;
  }

  /** Autenticação, chave de idempotência e corpo de uma mutação. */
  async function begin<T>(
    c: Context,
    decode: (body: unknown) => T,
  ): Promise<Response | { device: DeviceAuth; idem: Idem; body: T }> {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key");
    if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, MAX_BODY_CHARS);
    if (raw === null || (c.req.method === "DELETE" && raw !== "")) return fail(c, "invalid_input");
    let body: T;
    try {
      body = decode(raw ? JSON.parse(raw) : null);
    } catch {
      return fail(c, "invalid_input");
    }
    const idem: Idem = {
      workspaceId: device.workspaceId,
      actorKey: device.deviceId,
      operation: `${c.req.method} ${c.req.path.toLowerCase()}`,
      key,
      bodyHash: hashBody(raw),
    };
    return { device, idem, body };
  }

  function replay(c: Context, prior: Awaited<ReturnType<typeof lookupIdempotency>>): Response | null {
    if (prior.kind === "conflict") return fail(c, "conflict");
    if (prior.kind !== "hit") return null;
    return prior.status === 204 ? c.body(null, 204) : c.json(prior.response, prior.status as 200 | 201);
  }

  /** Aplica a mudança com auditoria, evento e chave de idempotência na mesma transação. */
  async function commit(
    c: Context,
    device: DeviceAuth,
    idem: Idem,
    apply: (tx: SqlExecutor) => Promise<Outcome>,
  ): Promise<Response> {
    const { workspaceId, deviceId } = device;
    let notify = false;
    let refused: ErrorCode | undefined;
    const response = await deps.client
      .transaction(async (tx) => {
        await lockAuditChain(tx, workspaceId);
        const prior = replay(c, await lookupIdempotency(tx, idem));
        if (prior) return prior;
        const result = await apply(tx);
        if (typeof result === "string") {
          // Sem efeito parcial: o que a mudança já gravou é desfeito junto.
          refused = result;
          throw new Error(result);
        }
        await appendAudit(tx, {
          workspaceId,
          actor: { type: "device", id: deviceId },
          ...(result.botId ? { botId: result.botId } : {}),
          action: result.action,
          target: result.target,
          purpose: result.purpose,
          result: result.result ?? "succeeded",
        });
        if (result.account) {
          await mailAccountChanged(tx, result.account);
          notify = true;
        }
        await saveIdempotency(tx, { ...idem, status: result.status, response: result.response });
        return result.status === 204 ? c.body(null, 204) : c.json(result.response, result.status as 200 | 201);
      })
      .catch((error: unknown) => {
        if (refused !== undefined) return fail(c, refused);
        throw error;
      });
    if (notify && refused === undefined) deps.hub?.notify(workspaceId);
    return response;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Contas

  routes.get("/projects/:projectId/mail-accounts", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const projectId = (c.req.param("projectId") ?? "").toLowerCase();
    const queries = c.req.queries();
    if (Object.entries(queries).some(([k, v]) => (k !== "limit" && k !== "after") || v?.length !== 1))
      return fail(c, "invalid_input");
    const limit = parseLimit(c.req.query("limit"));
    if (limit === null) return fail(c, "invalid_input");
    let after: string | undefined;
    const rawAfter = c.req.query("after");
    if (rawAfter !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(rawAfter)) return fail(c, "invalid_input");
      const [prefix, project, id, ...rest] = Buffer.from(rawAfter, "base64url").toString().split(":");
      if (prefix !== "m1" || project !== projectId || !id || !UUID.test(id) || rest.length)
        return fail(c, "invalid_input");
      after = id.toLowerCase();
    }
    if (!(await mailProjectExists(deps.client, device.workspaceId, projectId, false))) return fail(c, "not_found");
    const page = await listMailAccountRows(deps.client, device.workspaceId, projectId, limit, after);
    const last = page.items.at(-1);
    return c.json({
      items: page.items.map(toMailAccount),
      nextCursor: page.hasMore && last ? Buffer.from(["m1", projectId, last.id].join(":")).toString("base64url") : null,
    });
  });

  routes.post("/projects/:projectId/mail-accounts", async (c) => {
    const started = await begin<MailAccountCreateRequest>(c, decodeMailAccountCreateRequest);
    if (started instanceof Response) return started;
    const { device, idem, body } = started;
    const { workspaceId } = device;
    const projectId = (c.req.param("projectId") ?? "").toLowerCase();
    const address = normalizeMailAddress(body.address);
    const imapHost = normalizeMailHost(body.imapHost);
    const smtpHost = normalizeMailHost(body.smtpHost);
    if (!address || !imapHost || !smtpHost) return fail(c, "invalid_input");
    const secretId = body.secretId.toLowerCase();
    return commit(c, device, idem, async (tx) => {
      if (!(await mailProjectExists(tx, workspaceId, projectId, true))) return "not_found";
      if (await mailAddressTaken(tx, workspaceId, projectId, address)) return "conflict";
      if (!(await mailSecretUsable(tx, workspaceId, secretId, projectId))) return "invalid_input";
      const row = await insertMailAccount(tx, {
        workspaceId,
        projectId,
        label: body.label.trim(),
        address,
        imapHost,
        smtpHost,
        smtpPort: body.smtpPort,
        username: body.username,
        secretId,
      });
      return {
        status: 201,
        response: toMailAccount(row),
        action: "mail.account.created",
        target: `mail_account:${row.id}`,
        purpose: `smtp.${row.smtp_port}`,
        account: row,
      };
    });
  });

  routes.get("/mail-accounts/:id", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const row = await getMailAccountRow(deps.client, device.workspaceId, (c.req.param("id") ?? "").toLowerCase());
    return row ? c.json(toMailAccount(row)) : fail(c, "not_found");
  });

  routes.patch("/mail-accounts/:id", async (c) => {
    const started = await begin<MailAccountPatchRequest>(c, decodeMailAccountPatchRequest);
    if (started instanceof Response) return started;
    const { device, idem, body } = started;
    const { version, ...fields } = body;
    if (Object.keys(fields).length === 0) return fail(c, "invalid_input");
    const imapHost = body.imapHost !== undefined ? normalizeMailHost(body.imapHost) : undefined;
    const smtpHost = body.smtpHost !== undefined ? normalizeMailHost(body.smtpHost) : undefined;
    if (imapHost === null || smtpHost === null) return fail(c, "invalid_input");
    const secretId = body.secretId?.toLowerCase();
    const id = (c.req.param("id") ?? "").toLowerCase();
    return commit(c, device, idem, async (tx) => {
      const row = await getMailAccountRow(tx, device.workspaceId, id, true);
      if (!row) return "not_found";
      if (row.version !== version) return "conflict";
      if (secretId !== undefined && !(await mailSecretUsable(tx, device.workspaceId, secretId, row.project_id)))
        return "invalid_input";
      // Mudou como conectar: o último teste deixa de valer.
      const connection =
        (imapHost !== undefined && imapHost !== row.imap_host) ||
        (smtpHost !== undefined && smtpHost !== row.smtp_host) ||
        (body.smtpPort !== undefined && body.smtpPort !== row.smtp_port) ||
        (body.username !== undefined && body.username !== row.username) ||
        (secretId !== undefined && secretId !== row.secret_id);
      let state: MailAccountState = row.state;
      if (body.enabled === false) state = "disabled";
      else if (body.enabled === true && row.state === "disabled") state = "unchecked";
      else if (connection && state !== "disabled") state = "unchecked";
      const updated = await updateMailAccount(tx, row, {
        ...(body.label !== undefined ? { label: body.label.trim() } : {}),
        ...(imapHost !== undefined ? { imapHost } : {}),
        ...(smtpHost !== undefined ? { smtpHost } : {}),
        ...(body.smtpPort !== undefined ? { smtpPort: body.smtpPort } : {}),
        ...(body.username !== undefined ? { username: body.username } : {}),
        ...(secretId !== undefined ? { secretId } : {}),
        state,
        ...(state !== row.state || connection ? { errorCode: null } : {}),
      });
      return {
        status: 200,
        response: toMailAccount(updated),
        action:
          state !== row.state && (state === "disabled" || row.state === "disabled")
            ? state === "disabled"
              ? "mail.account.disabled"
              : "mail.account.enabled"
            : "mail.account.updated",
        target: `mail_account:${id}`,
        purpose: connection ? "connection" : "mail",
        account: updated,
      };
    });
  });

  routes.delete("/mail-accounts/:id", async (c) => {
    const started = await begin<null>(c, (raw) => {
      if (raw !== null) throw new Error("invalid_input");
      return null;
    });
    if (started instanceof Response) return started;
    const { device, idem } = started;
    const id = (c.req.param("id") ?? "").toLowerCase();
    return commit(c, device, idem, async (tx) => {
      const row = await getMailAccountRow(tx, device.workspaceId, id, true);
      if (!row) return "not_found";
      // A senha é do dono (cartão de chave) e continua no Vault; o acesso dos bots sai junto com a conta.
      await tx.query("DELETE FROM mail_bot_access WHERE workspace_id = $1 AND account_id = $2", [
        device.workspaceId,
        id,
      ]);
      const updated = await updateMailAccount(tx, row, { removed: true, state: "disabled", errorCode: null });
      return {
        status: 204,
        response: {},
        action: "mail.account.removed",
        target: `mail_account:${id}`,
        purpose: "mail",
        account: updated,
      };
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Teste de conexão

  routes.post("/mail-accounts/:id/check", async (c) => {
    const started = await begin<null>(c, (raw) => {
      if (raw !== null && !(typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 0))
        throw new Error("invalid_input");
      return null;
    });
    if (started instanceof Response) return started;
    const { device, idem } = started;
    const { workspaceId } = device;
    const id = (c.req.param("id") ?? "").toLowerCase();
    const prior = replay(c, await lookupIdempotency(deps.client, idem));
    if (prior) return prior;

    // Senha aberta sob bloqueio da cadeia de auditoria, com `vault.read` na mesma transação; o valor fica só aqui.
    type Opened = ErrorCode | { row: MailAccountRow; password: string | null };
    const opened = await deps.client.transaction(async (tx): Promise<Opened> => {
      await lockAuditChain(tx, workspaceId);
      const row = await getMailAccountRow(tx, workspaceId, id);
      if (!row) return "not_found";
      if (row.state === "disabled") return "conflict";
      const secret = await openMailPassword(tx, deps.socket, row);
      if (secret === "unavailable") return "unavailable";
      return { row, password: secret === "not_found" ? null : secret.password };
    });
    if (typeof opened === "string") return fail(c, opened);
    const { row } = opened;

    // Segredo revogado ou sem concessão ao projeto: a conta não entra, como senha errada.
    let result: MailCheckResult;
    if (opened.password === null) {
      result = { ok: false, code: "auth_failed" };
    } else {
      try {
        result = await check({
          imapHost: row.imap_host,
          smtpHost: row.smtp_host,
          smtpPort: row.smtp_port,
          username: row.username,
          password: opened.password,
        });
      } catch {
        result = { ok: false, code: "unreachable" };
      }
    }
    const state: MailAccountState = result.ok ? "ok" : result.code === "auth_failed" ? "invalid" : "unavailable";
    const errorCode = result.ok ? null : result.code;

    return commit(c, device, idem, async (tx) => {
      const current = await getMailAccountRow(tx, workspaceId, id, true);
      if (!current) return "not_found";
      // A conta mudou (ou foi desligada) durante o teste: o resultado não vale para ela.
      if (current.version !== row.version) return "conflict";
      const updated = await updateMailAccount(tx, current, { state, errorCode, checked: true });
      const response: MailAccountCheckResult = {
        state: updated.state,
        checkedAt: (updated.last_checked_at ?? new Date()).toISOString(),
        ...(updated.error_code ? { errorCode: updated.error_code } : {}),
        version: updated.version,
      };
      return {
        status: 200,
        response,
        action: "mail.account.checked",
        target: `mail_account:${id}`,
        purpose: result.ok ? "check.ok" : `check.${result.code}`,
        result: result.ok ? "succeeded" : "failed",
        account: updated,
      };
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Acesso dos bots

  routes.get("/mail-accounts/:id/bots", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const row = await getMailAccountRow(deps.client, device.workspaceId, (c.req.param("id") ?? "").toLowerCase());
    if (!row) return fail(c, "not_found");
    return c.json({ items: await listMailBotAccess(deps.client, row) });
  });

  routes.put("/mail-accounts/:id/bots/:botId", async (c) => {
    const started = await begin<MailBotAccessPut>(c, decodeMailBotAccessPut);
    if (started instanceof Response) return started;
    const { device, idem, body } = started;
    const recipients = normalizeRecipients(body.recipients);
    if (!recipients) return fail(c, "invalid_input");
    const id = (c.req.param("id") ?? "").toLowerCase();
    const botId = (c.req.param("botId") ?? "").toLowerCase();
    return commit(c, device, idem, async (tx) => {
      const row = await getMailAccountRow(tx, device.workspaceId, id, true);
      if (!row) return "not_found";
      // Só bot com vínculo ativo no projeto da conta (inclui bot de outro workspace: não existe aqui).
      if (!(await botActiveInProject(tx, device.workspaceId, botId, row.project_id))) return "not_found";
      const access = await putMailBotAccess(tx, row, botId, {
        version: body.version,
        canRead: body.canRead,
        canSend: body.canSend,
        recipients,
      });
      if (access === "conflict") return "conflict";
      return {
        status: 200,
        response: access,
        action: "mail.access.updated",
        target: `mail_account:${id}`,
        // Sem endereços de terceiros na auditoria: só as permissões e quantos destinatários.
        purpose: `${body.canRead ? "read" : "noread"}.${body.canSend ? "send" : "nosend"}.r${recipients.length}`,
        botId,
        account: row,
      };
    });
  });

  return routes;
}
