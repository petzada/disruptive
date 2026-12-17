/**
 * Login do Claude Code do bot pelo app (#350; contrato `POST /bots/:id/login`, ADR 0004).
 *
 * - `POST /bots/:id/login` com `{}`: o runner do bot inicia `claude auth login` no próprio container e a resposta traz
 *   `{state: "awaiting_code", url}`. A URL é conferida de novo aqui: só `https://` de um host da Anthropic.
 * - `POST /bots/:id/login/code` com `{code}`: o código vai ao processo que espera no container. Resposta
 *   `{state: "ok" | "failed" | "unavailable"}`.
 *
 * O login é por bot (o `~/.claude` mora no volume de cada container). O código e os tokens nunca passam pelo modelo, por
 * log, evento ou resposta: só o resultado vai para a auditoria. Respostas sem cache (middleware do app).
 */
import { type Context, Hono } from "hono";
import { appendAudit } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import type { SqlClient } from "../db/client.ts";
import { readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import { fail } from "../http.ts";
import { log } from "../log.ts";
import type { ClaudeLoginClient } from "../machine/claude.ts";
import { type ClaudeLoginResult, decodeClaudeLoginCodeRequest } from "../machine/contracts.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 8 * 1024;

export interface ClaudeLoginDeps {
  client: SqlClient;
  webOrigin: string | undefined;
  login: ClaudeLoginClient;
}

async function requireDevice(c: Context<AuthEnv>, deps: ClaudeLoginDeps): Promise<DeviceAuth | Response> {
  if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
  const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
  return device ?? fail(c, "unauthenticated");
}

async function botExists(client: SqlClient, workspaceId: string, botId: string): Promise<boolean> {
  const rows = await client.query<{ id: string }>("SELECT id FROM bot WHERE workspace_id = $1 AND id = $2", [
    workspaceId,
    botId,
  ]);
  return rows.length > 0;
}

async function readJson(c: Context): Promise<unknown> {
  const raw = await readBodyLimited(c.req.raw, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  if (raw === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function createClaudeLoginRoutes(deps: ClaudeLoginDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  /** Um pedido por bot de cada vez: um segundo enquanto o primeiro corre responde 409. */
  const busy = new Set<string>();

  const run = async (
    c: Context<AuthEnv>,
    action: "start" | "code",
    call: (botId: string) => Promise<ClaudeLoginResult>,
  ) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id") ?? "";
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const botId = rawId.toLowerCase();
    if (!(await botExists(deps.client, device.workspaceId, botId))) return fail(c, "not_found");
    if (busy.has(botId)) return fail(c, "conflict");
    busy.add(botId);
    let result: ClaudeLoginResult;
    try {
      result = await call(botId);
    } finally {
      busy.delete(botId);
    }
    // Só o resultado: nem URL nem código entram no log ou na auditoria.
    log("info", "login do claude do bot", { action, state: result.state });
    if (action === "code" || result.state !== "awaiting_code") {
      await deps.client
        .transaction((tx) =>
          appendAudit(tx, {
            workspaceId: device.workspaceId,
            actor: { type: "device", id: device.deviceId },
            botId,
            action: "bot.claude_login",
            target: `bot:${botId}`,
            purpose: "claude_login",
            result: result.state === "ok" ? "succeeded" : "failed",
          }),
        )
        .catch(() => log("warn", "falha ao auditar login do claude"));
    }
    if (result.state === "unavailable") return fail(c, "unavailable");
    return c.json(result, 200);
  };

  routes.post("/bots/:id/login", async (c) => {
    const body = await readJson(c);
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).length > 0)
      return fail(c, "invalid_input");
    return run(c, "start", (botId) => deps.login(botId));
  });

  routes.post("/bots/:id/login/code", async (c) => {
    const parsed = decodeClaudeLoginCodeRequest(await readJson(c));
    if (parsed._tag === "None") return fail(c, "invalid_input");
    const { code } = parsed.value;
    return run(c, "code", (botId) => deps.login(botId, code));
  });

  return routes;
}
