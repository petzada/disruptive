/**
 * Segredos do WhatsApp no Vault (spec M4-03 §Regras 9; ADR 0005): a chave do WhatsMiau (colada pelo dono por
 * `POST /secrets` com `purpose: "connector"`) e o token do caminho do webhook (criado aqui). Sempre finalidade
 * `connector`, lidos sob bloqueio (`FOR SHARE`/`FOR UPDATE`) e com `vault.read`/`vault.create`/`vault.rotate`/
 * `vault.revoke` na auditoria da mesma transação. O valor nunca vai para log, evento, auditoria ou resposta.
 *
 * Quem chama já segura `lockAuditChain` do workspace.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendAudit } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import type { VaultSocket } from "../vault/client.ts";

export const WHATSAPP_ACTOR = { type: "system", id: "whatsapp" } as const;

/** Token do caminho do webhook: 32 bytes aleatórios em base64url (43 caracteres). */
export const WEBHOOK_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function newWebhookToken(): string {
  return randomBytes(32).toString("base64url");
}

export function tokenHash(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

/** Cria o segredo do token do webhook (`custom`, finalidade `connector`, sem concessão). */
export async function sealWebhookSecret(
  tx: SqlExecutor,
  socket: VaultSocket,
  workspaceId: string,
  token: string,
): Promise<string> {
  const id = crypto.randomUUID();
  const ciphertext = await socket("seal", id, "custom", token);
  await tx.query(
    "INSERT INTO vault_secret (id, workspace_id, name, type, purpose, ciphertext) VALUES ($1, $2, 'whatsapp-webhook', 'custom', 'connector', $3)",
    [id, workspaceId, ciphertext],
  );
  await appendAudit(tx, {
    workspaceId,
    actor: WHATSAPP_ACTOR,
    action: "vault.create",
    target: `secret:${id}`,
    purpose: "connector",
    result: "succeeded",
  });
  return id;
}

/** Troca o valor do token do webhook no mesmo segredo. */
export async function rotateWebhookSecret(
  tx: SqlExecutor,
  socket: VaultSocket,
  workspaceId: string,
  secretId: string,
  token: string,
): Promise<boolean> {
  const [current] = await tx.query<{ id: string }>(
    `SELECT id FROM vault_secret
      WHERE workspace_id = $1 AND id = $2 AND purpose = 'connector' AND type = 'custom' AND revoked_at IS NULL
      FOR UPDATE`,
    [workspaceId, secretId],
  );
  if (!current) return false;
  const ciphertext = await socket("seal", secretId, "custom", token);
  await tx.query(
    "UPDATE vault_secret SET ciphertext = $3, version = version + 1, updated_at = now() WHERE workspace_id = $1 AND id = $2",
    [workspaceId, secretId, ciphertext],
  );
  await appendAudit(tx, {
    workspaceId,
    actor: WHATSAPP_ACTOR,
    action: "vault.rotate",
    target: `secret:${secretId}`,
    purpose: "connector",
    result: "succeeded",
  });
  return true;
}

/** Revoga o segredo do token do webhook (a conta foi removida). */
export async function revokeWebhookSecret(tx: SqlExecutor, workspaceId: string, secretId: string): Promise<void> {
  const [row] = await tx.query<{ id: string }>(
    `UPDATE vault_secret SET revoked_at = now(), updated_at = now(), version = version + 1
      WHERE workspace_id = $1 AND id = $2 AND purpose = 'connector' AND revoked_at IS NULL RETURNING id`,
    [workspaceId, secretId],
  );
  if (!row) return;
  await tx.query("DELETE FROM vault_grant WHERE workspace_id = $1 AND secret_id = $2", [workspaceId, secretId]);
  await appendAudit(tx, {
    workspaceId,
    actor: WHATSAPP_ACTOR,
    action: "vault.revoke",
    target: `secret:${secretId}`,
    purpose: "connector",
    result: "succeeded",
  });
}

/** Confere que o segredo existe, é do workspace, finalidade `connector` e não foi revogado (sem abrir). */
export async function connectorSecretExists(tx: SqlExecutor, workspaceId: string, secretId: string): Promise<boolean> {
  const [row] = await tx.query(
    `SELECT 1 FROM vault_secret
      WHERE workspace_id = $1 AND id = $2 AND purpose = 'connector' AND revoked_at IS NULL FOR SHARE`,
    [workspaceId, secretId],
  );
  return row !== undefined;
}

/**
 * Abre a chave do WhatsMiau sob bloqueio e grava `vault.read` com `purpose` dizendo para quê. `not_found` para
 * segredo ausente, revogado ou de outra finalidade; `unavailable` com o Vault fora.
 */
export async function openApiKey(
  tx: SqlExecutor,
  socket: VaultSocket,
  input: { workspaceId: string; secretId: string; use: string },
): Promise<string | "not_found" | "unavailable"> {
  const [secret] = await tx.query<{ id: string; type: "api_key" | "custom" | "oauth"; ciphertext: string }>(
    `SELECT id, type, ciphertext FROM vault_secret
      WHERE workspace_id = $1 AND id = $2 AND purpose = 'connector' AND revoked_at IS NULL FOR SHARE`,
    [input.workspaceId, input.secretId],
  );
  const audit = {
    workspaceId: input.workspaceId,
    actor: WHATSAPP_ACTOR,
    action: "vault.read",
    target: `secret:${input.secretId}`,
    purpose: `connector.whatsapp.${input.use}`,
  };
  if (!secret) {
    await appendAudit(tx, { ...audit, result: "denied" });
    return "not_found";
  }
  try {
    const value = await socket("open", secret.id, secret.type, secret.ciphertext);
    await appendAudit(tx, { ...audit, result: "succeeded" });
    return value;
  } catch {
    await appendAudit(tx, { ...audit, result: "failed" });
    return "unavailable";
  }
}
