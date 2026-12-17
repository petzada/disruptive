import { createHmac, timingSafeEqual } from "node:crypto";
import { CONNECTOR_CIMD_PATH } from "../../../../packages/contracts/src/bots/connectors.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { redact } from "../memory/embeddings.ts";
import type { VaultSocket } from "../vault/client.ts";
import { matchesGitHub } from "./github-events.ts";
import { auditTrigger, reserve } from "./scheduler.ts";
import { getRoutine, RoutineError, uuid } from "./store.ts";

export const MAX_BODY = 64 * 1024;

function verifyStandard(secret: string, headers: Headers, id: string, raw: Uint8Array, now: Date) {
  const timestamp = headers.get("webhook-timestamp") ?? "";
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(now.getTime() / 1000 - Number(timestamp)) > 300) return false;
  const key = secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : secret;
  if (!key.length) return false;
  const digest = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(raw).digest("base64");
  return (headers.get("webhook-signature") ?? "")
    .split(" ")
    .some(
      (part) =>
        /^v1,[A-Za-z0-9+/]{43}=$/.test(part) && timingSafeEqual(Buffer.from(part.slice(3)), Buffer.from(digest)),
    );
}
function verifyGitHub(secret: string, headers: Headers, raw: Uint8Array) {
  const signature = headers.get("x-hub-signature-256") ?? "";
  return (
    /^sha256=[0-9a-f]{64}$/i.test(signature) &&
    timingSafeEqual(Buffer.from(signature.slice(7), "hex"), createHmac("sha256", secret).update(raw).digest())
  );
}

async function readBytes(request: Request) {
  const bytes = new Uint8Array(MAX_BODY);
  let size = 0;
  if (request.body)
    for await (const part of request.body) {
      if (size + part.length > MAX_BODY) return null;
      bytes.set(part, size);
      size += part.length;
    }
  return bytes.subarray(0, size);
}

function limiter() {
  const counts = new Map<string, number>();
  let minute = 0;
  return (key: string, now: Date) => {
    const current = Math.floor(now.getTime() / 60000);
    if (current !== minute) {
      minute = current;
      counts.clear();
    }
    const count = counts.get(key) ?? 0;
    if (count >= 30 || (!count && counts.size >= 10000)) return false;
    counts.set(key, count + 1);
    return true;
  };
}

/**
 * `whatsapp`: tratador de `POST /webhooks/whatsapp/:token` (#290), com limites próprios (corpo até 256 KB).
 *
 * `cimd`: documento CIMD dos conectores MCP (#283), servido em `GET /webhooks/oauth/client-metadata.json`. É público
 * por definição (o servidor de autorização busca o `client_id`) e não tem dado de workspace nem segredo.
 */
export function webhookListener(
  sql: SqlClient,
  vault: VaultSocket,
  clock = () => new Date(),
  cimd?: Record<string, unknown> | null,
  whatsapp?: (request: Request, ip: string) => Promise<Response>,
) {
  const allow = limiter();
  async function receive(request: Request, ip: string) {
    const match = /^\/webhooks\/(github|routines)\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (!match || request.method !== "POST" || request.headers.has("upgrade")) return 404;
    const hook = match[2]?.toLowerCase() ?? "";
    const source = match[1] === "github" ? "github" : "webhook";
    const now = clock();
    if (!allow(`ip:${ip}`, now)) return 429;
    if (!uuid.test(hook)) return 401;
    if (!allow(`hook:${hook}`, now)) return 429;
    const raw = await readBytes(request);
    if (!raw) return 413;
    const headers = request.headers;
    const id = headers.get(source === "github" ? "x-github-delivery" : "webhook-id") ?? "";
    return sql.transaction(async (tx) => {
      const [endpoint] = await tx.query<{ workspace_id: string; routine_id: string }>(
        "SELECT workspace_id,routine_id FROM webhook_endpoint WHERE hook_id=$1",
        [hook],
      );
      if (!endpoint) return 401;
      const ws = endpoint.workspace_id;
      await lockAuditChain(tx, ws);
      const r = await getRoutine(tx, ws, endpoint.routine_id, true);
      if (r.state !== "active" || r.triggerKind !== source) return 401;
      const [row] = await tx.query<{ id: string; ciphertext: string }>(
        `SELECT s.id,s.ciphertext FROM webhook_endpoint e
 JOIN vault_secret s ON s.workspace_id=e.workspace_id AND s.id=e.secret_id
 WHERE e.workspace_id=$1 AND e.routine_id=$2 AND e.hook_id=$3 AND s.type='custom' AND s.revoked_at IS NULL FOR SHARE`,
        [ws, r.id, hook],
      );
      if (!row) return 401;
      const secret = await vault("open", row.id, "custom", row.ciphertext).catch(() => null);
      await appendAudit(tx, {
        workspaceId: ws,
        actor: { type: "system", id: "webhooks" },
        action: "vault.read",
        target: `secret:${row.id}`,
        purpose: "webhook",
        result: secret ? "succeeded" : "failed",
      });
      if (!secret) {
        await auditTrigger(tx, ws, r, source, "failed");
        return 503;
      }
      const valid =
        /^[A-Za-z0-9_.:-]{1,200}$/.test(id) &&
        (source === "github" ? verifyGitHub(secret, headers, raw) : verifyStandard(secret, headers, id, raw, clock()));
      if (!valid) {
        await auditTrigger(tx, ws, r, source, "denied");
        return 401;
      }
      let payload: unknown;
      let data: string;
      try {
        payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
        // Uma linha JSON delimitada pelo servidor. O corpo não pode encerrar o bloco nem definir a origem.
        data = JSON.stringify({ source, untrusted: true, payload }, (key, value: unknown) => {
          if (/(?:api[_ -]?key|token|secret|password|passwd|senha|segredo|authorization|cookie)$/i.test(key))
            return "[oculto]";
          return typeof value === "string" ? redact(value) : value;
        }).replace(/[\u2028\u2029]/g, " ");
      } catch {
        await auditTrigger(tx, ws, r, source, "blocked");
        return 400;
      }
      if (data.length > 90000) {
        await auditTrigger(tx, ws, r, source, "blocked");
        return 413;
      }
      if (
        source === "github" &&
        (!matchesGitHub(r.triggerConfig, headers.get("x-github-event"), payload) ||
          !(
            await tx.query("SELECT 1 FROM project_repo WHERE workspace_id=$1 AND project_id=$2 AND repo=$3 FOR SHARE", [
              ws,
              r.projectId,
              r.triggerConfig.repo,
            ])
          ).length)
      ) {
        await auditTrigger(tx, ws, r, source, "blocked");
        return 401;
      }
      await reserve(tx, ws, r, now, { source, id, data });
      return 202;
    });
  }
  return async (request: Request, ip: string) => {
    if (new URL(request.url).pathname.startsWith("/webhooks/whatsapp/"))
      return whatsapp ? whatsapp(request, ip) : new Response(null, { status: 404 });
    if (new URL(request.url).pathname === CONNECTOR_CIMD_PATH) {
      if (!cimd || (request.method !== "GET" && request.method !== "HEAD") || request.headers.has("upgrade"))
        return new Response(null, { status: 404 });
      if (!allow(`ip:${ip}`, clock())) return new Response(null, { status: 429 });
      return Response.json(cimd, {
        headers: { "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" },
      });
    }
    try {
      return new Response(null, { status: await receive(request, ip) });
    } catch (error) {
      return new Response(null, { status: error instanceof RoutineError ? 401 : 503 });
    }
  };
}
