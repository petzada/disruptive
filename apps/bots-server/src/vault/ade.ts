import { Hono } from "hono";
import { appendAudit } from "../audit/chain.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import type { SqlClient } from "../db/client.ts";
import { readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import { fail } from "../http.ts";
import { CredentialStore } from "../machine/credentials.ts";
import type { VaultSocket } from "./client.ts";
import { ADE_LEASE_TTL_MS, vaultResolver } from "./resolve.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURPOSES = new Set(["github_master", "cloudflare_master", "environment", "oauth"]);
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_USES_BATCH = 100;
const MAX_USES_BODY_BYTES = 256 * 1024;

export interface AdeUseItem {
  id: string;
  secretId: string;
  purpose: string;
  usedAt: string;
}

export interface AdeVaultDeps {
  client: SqlClient;
  socket: VaultSocket;
  now?: () => number;
}

function parseUsesBody(raw: string): AdeUseItem[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "items") return null;
  const rawItems = (parsed as { items: unknown }).items;
  if (!Array.isArray(rawItems) || rawItems.length > MAX_USES_BATCH) return null;

  const items: AdeUseItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const entryKeys = Object.keys(entry);
    if (entryKeys.length !== 4 || !["id", "secretId", "purpose", "usedAt"].every((k) => entryKeys.includes(k))) {
      return null;
    }
    const { id, secretId, purpose, usedAt } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !UUID.test(id)) return null;
    if (typeof secretId !== "string" || !UUID.test(secretId)) return null;
    if (typeof purpose !== "string" || !PURPOSES.has(purpose)) return null;
    if (typeof usedAt !== "string" || !ISO_UTC_RE.test(usedAt) || Number.isNaN(Date.parse(usedAt))) return null;
    items.push({
      id: id.toLowerCase(),
      secretId: secretId.toLowerCase(),
      purpose,
      usedAt: new Date(usedAt).toISOString(),
    });
  }
  return items;
}

/**
 * Rotas exclusivas do transporte nativo de dispositivos `desktop` pareados (spec M2-08):
 * - `POST /ade/secrets/:id/lease`: entrega `{ value, version, expiresAt }` só para concessão ADE.
 * - `POST /ade/uses`: sincroniza usos offline `{ items: [{ id, secretId, purpose, usedAt }] }` com
 *   deduplicação por dispositivo e registro na trilha de auditoria encadeada sem nenhum valor.
 */
export function createAdeVaultRoutes({ client, socket, now = Date.now }: AdeVaultDeps) {
  const app = new Hono<AuthEnv>();
  const resolver = vaultResolver(client, socket, new CredentialStore());

  app.post("/ade/secrets/:id/lease", async (c) => {
    // Exclusivo do transporte nativo: navegador/webview envia Origin e é recusado.
    if (c.req.header("origin") !== undefined) return fail(c, "forbidden");
    const token = readBearer(c.req.header("authorization"));
    if (!token) return fail(c, "unauthenticated");
    const id = c.req.param("id")?.toLowerCase() ?? "";
    if (!UUID.test(id) || Object.keys(c.req.query()).length > 0) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, 4096);
    if (raw === null) return fail(c, "invalid_input");
    if (raw.trim() !== "" && raw.trim() !== "{}") return fail(c, "invalid_input");
    try {
      const result = await resolver.resolveForProxy({ kind: "ade", token }, id);
      if (typeof result === "string") return fail(c, result);
      c.header("Cache-Control", "no-store");
      return c.json(
        { value: result.value, version: result.version, expiresAt: new Date(now() + ADE_LEASE_TTL_MS).toISOString() },
        200,
      );
    } catch {
      return fail(c, "unavailable");
    }
  });

  app.post("/ade/uses", async (c) => {
    if (c.req.header("origin") !== undefined) return fail(c, "forbidden");
    const token = readBearer(c.req.header("authorization"));
    if (!token) return fail(c, "unauthenticated");
    if (Object.keys(c.req.query()).length > 0) return fail(c, "invalid_input");
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("content-type") ?? "")) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, MAX_USES_BODY_BYTES);
    if (raw === null) return fail(c, "invalid_input");
    const items = parseUsesBody(raw);
    if (items === null) return fail(c, "invalid_input");

    try {
      const outcome = await client.transaction(async (tx) => {
        const device = await authenticateDevice(tx, token);
        if (!device) return { ok: false as const, code: "unauthenticated" as const };
        const [desktop] = await tx.query(
          "SELECT id FROM device WHERE id=$1 AND kind='desktop' AND revoked_at IS NULL FOR SHARE",
          [device.deviceId],
        );
        if (!desktop) return { ok: false as const, code: "forbidden" as const };
        // A revoga??o posterior n?o invalida o hist?rico de usos offline.
        // Validar o lote inteiro antes da primeira escrita evita uma auditoria parcial.
        const [invalid] = await tx.query(
          `SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS u("secretId" uuid, purpose text)
           WHERE NOT EXISTS (SELECT 1 FROM vault_secret s
             WHERE s.workspace_id=$2 AND s.id=u."secretId" AND s.purpose=u.purpose)
           LIMIT 1`,
          [JSON.stringify(items), device.workspaceId],
        );
        if (invalid) return { ok: false as const, code: "invalid_input" as const };
        let accepted = 0;
        let deduplicated = 0;
        for (const item of items) {
          const inserted = await tx.query<{ id: string }>(
            `INSERT INTO vault_ade_use (workspace_id, device_id, id, secret_id, purpose, used_at)
             VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
             ON CONFLICT (device_id, id) DO NOTHING
             RETURNING id`,
            [device.workspaceId, device.deviceId, item.id, item.secretId, item.purpose, item.usedAt],
          );
          if (inserted.length > 0) {
            await appendAudit(tx, {
              workspaceId: device.workspaceId,
              actor: { type: "device", id: device.deviceId },
              botId: null,
              action: "vault.ade_use",
              target: `secret:${item.secretId}`,
              purpose: item.purpose,
              result: "succeeded",
            });
            accepted += 1;
          } else {
            deduplicated += 1;
          }
        }
        return { ok: true as const, accepted, deduplicated };
      });
      if (!outcome.ok) return fail(c, outcome.code);
      return c.json({ accepted: outcome.accepted, deduplicated: outcome.deduplicated }, 200);
    } catch {
      return fail(c, "unavailable");
    }
  });

  return app;
}
