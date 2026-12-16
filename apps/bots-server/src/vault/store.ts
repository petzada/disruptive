import { appendAudit } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import type { DeviceAuth } from "../devices/store.ts";
import { type Access, listSecretMetadata, type Purpose, type Secret, type VaultSocket } from "./client.ts";

export type Change =
  | {
      kind: "create";
      type: Secret["type"];
      master?: "cloudflare_master";
      /** Segredo de integração do servidor (#283): nunca injetado no container nem entregue à ADE. */
      purpose?: "connector";
      name: string;
      access: Access;
      value: string;
    }
  | { kind: "update"; id: string; version: number; name?: string; access?: Access; value?: string }
  | { kind: "revoke"; id: string };

export class VaultError extends Error {
  constructor(readonly code: "conflict" | "invalid_input" | "not_found") {
    super(code);
  }
}

// A v1 não recebe finalidade. Reservamos o nome cloudflare_master na criação e persistimos
// a classificação separadamente do nome editável. Todo github_token é restrito ao proxy.
function classify(type: Secret["type"], name: string): Purpose {
  if (type === "github_token") return "github_master";
  if (name.toLowerCase() === "cloudflare_master") return "cloudflare_master";
  return type === "oauth" ? "oauth" : "environment";
}

async function replaceAccess(tx: SqlExecutor, workspaceId: string, id: string, purpose: Purpose, access: Access) {
  await tx.query("DELETE FROM vault_grant WHERE workspace_id=$1 AND secret_id=$2", [workspaceId, id]);
  const grants = await tx.query(
    `INSERT INTO vault_grant (workspace_id,secret_id,purpose,bot_id,project_id,all_bots,ade)
   SELECT $1::uuid,$2::uuid,$3::text,b.id,NULL::uuid,false,false FROM bot b
    WHERE b.workspace_id=$1 AND b.id IN (SELECT jsonb_array_elements_text($4::text::jsonb)::uuid)
   UNION ALL SELECT $1,$2,$3,NULL::uuid,p.id,false,false FROM project p
    WHERE p.workspace_id=$1 AND p.id IN (SELECT jsonb_array_elements_text($5::text::jsonb)::uuid)
   UNION ALL SELECT $1,$2,$3,NULL::uuid,NULL::uuid,true,false WHERE $6::boolean
   UNION ALL SELECT $1,$2,$3,NULL::uuid,NULL::uuid,false,true WHERE $7::boolean
   RETURNING id`,
    [
      workspaceId,
      id,
      purpose,
      JSON.stringify(access.botIds),
      JSON.stringify(access.projectIds),
      access.allBots,
      access.ade,
    ],
  );
  if (grants.length !== access.botIds.length + access.projectIds.length + Number(access.allBots) + Number(access.ade))
    throw new VaultError("invalid_input");
}

// Sempre dentro da transação da chave de idempotência.
export async function changeSecret(tx: SqlExecutor, socket: VaultSocket, device: DeviceAuth, change: Change) {
  const { workspaceId, deviceId } = device;
  const id = change.kind === "create" ? crypto.randomUUID() : change.id;
  let purpose: Purpose;
  if (change.kind === "create") {
    // O onboarding pode indicar a finalidade diretamente, independente do nome exibido.
    purpose = change.master ?? change.purpose ?? classify(change.type, change.name);
    const ciphertext = await socket("seal", id, change.type, change.value);
    await tx.query("INSERT INTO vault_secret(id,workspace_id,name,type,purpose,ciphertext) VALUES($1,$2,$3,$4,$5,$6)", [
      id,
      workspaceId,
      change.name,
      change.type,
      purpose,
      ciphertext,
    ]);
  } else {
    const [current] = await tx.query<Pick<Secret, "id" | "version" | "purpose" | "type" | "name">>(
      "SELECT id,version,purpose,type,name FROM vault_secret WHERE id=$1 AND workspace_id=$2 AND revoked_at IS NULL FOR UPDATE",
      [id, workspaceId],
    );
    if (!current) throw new VaultError("not_found");
    purpose = current.purpose ?? classify(current.type, current.name);
    if (change.kind === "revoke") {
      await tx.query("UPDATE vault_secret SET revoked_at=now(),updated_at=now(),version=version+1 WHERE id=$1", [id]);
      await tx.query("DELETE FROM vault_grant WHERE secret_id=$1", [id]);
    } else {
      if (change.version !== current.version) throw new VaultError("conflict");
      if (change.name?.toLowerCase() === "cloudflare_master" && purpose !== "cloudflare_master")
        throw new VaultError("invalid_input");
      const ciphertext =
        change.value === undefined ? null : await socket("seal", current.id, current.type, change.value);
      await tx.query(
        `UPDATE vault_secret SET name=coalesce($2,name), ciphertext=coalesce($3,ciphertext),
     purpose=$4, version=version+1, updated_at=now() WHERE id=$1`,
        [id, change.name ?? null, ciphertext, purpose],
      );
    }
  }
  if (
    purpose === "connector" &&
    change.kind !== "revoke" &&
    change.access &&
    (change.access.botIds.length > 0 || change.access.allBots || change.access.ade)
  )
    throw new VaultError("invalid_input");
  if (change.kind !== "revoke" && change.access) await replaceAccess(tx, workspaceId, id, purpose, change.access);
  const action = change.kind === "update" && change.value !== undefined ? "rotate" : change.kind;
  await appendAudit(tx, {
    workspaceId,
    actor: { type: "device", id: deviceId },
    action: `vault.${action}`,
    target: `secret:${id}`,
    purpose,
    result: "succeeded",
  });
  if (change.kind === "revoke") return {};
  const [metadata] = await listSecretMetadata(tx, workspaceId, { id });
  if (!metadata) throw new Error("vault_unavailable");
  return metadata;
}
