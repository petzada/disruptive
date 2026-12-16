import { type AuditActor, appendAudit } from "../audit/chain.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { authenticateDevice } from "../devices/store.ts";
import type { CredentialStore } from "../machine/credentials.ts";
import type { Purpose, Secret, VaultSocket } from "./client.ts";

type Caller =
  | { kind: "machine"; instanceId: string; credential: string; runId: string; sessionId: string }
  | { kind: "ade"; token: string };
type Identity = { workspaceId: string; actor: AuditActor; projectId: string | null };

async function identify(tx: SqlExecutor, credentials: CredentialStore, caller: Caller): Promise<Identity | null> {
  if (caller.kind === "ade") {
    const device = await authenticateDevice(tx, caller.token);
    if (!device) return null;
    const [desktop] = await tx.query(
      "SELECT id FROM device WHERE id=$1 AND kind='desktop' AND revoked_at IS NULL FOR SHARE",
      [device.deviceId],
    );
    return desktop
      ? { workspaceId: device.workspaceId, actor: { type: "device", id: device.deviceId }, projectId: null }
      : null;
  }
  const auth = credentials.verify(caller.instanceId, caller.credential);
  if (!auth.ok) return null;
  const [scope] = await tx.query<{ workspace_id: string; project_id: string }>(
    `SELECT t.workspace_id,t.project_id FROM bot_turn t
   JOIN bot_project bp USING (workspace_id,bot_id,project_id)
   JOIN bot_session s ON s.workspace_id=t.workspace_id AND s.id=t.session_id
     AND s.bot_id=t.bot_id AND s.project_id=t.project_id AND s.conversation_id=t.conversation_id
   WHERE t.bot_id=$1 AND t.run_id=$2 AND t.session_id=$3 AND t.state='running' FOR SHARE`,
    [auth.record.botId, caller.runId, caller.sessionId],
  );
  return scope
    ? { workspaceId: scope.workspace_id, actor: { type: "bot", id: auth.record.botId }, projectId: scope.project_id }
    : null;
}

// Somente o servidor escolhe a finalidade. A credencial e a execução determinam bot e projeto.
export function vaultResolver(client: SqlClient, socket: VaultSocket, credentials: CredentialStore) {
  async function resolve(caller: Caller, id: string, purpose: Purpose, injection: boolean) {
    try {
      return await client.transaction(async (tx) => {
        const identity = await identify(tx, credentials, caller);
        if (!identity) return null;
        const { workspaceId, actor, projectId } = identity;
        const botId = actor.type === "bot" ? actor.id : null;
        if (!["github_master", "cloudflare_master", "oauth", "environment"].includes(purpose)) return null;
        const audit = { workspaceId, actor, botId, target: `secret:${id}`, purpose };
        // A mesma linha serializa a leitura com a substituição das concessões, rotação e revogação.
        const [secret] = await tx.query<Pick<Secret, "type" | "ciphertext" | "version" | "id">>(
          `SELECT id,type,ciphertext,version FROM vault_secret
      WHERE id=$1 AND workspace_id=$2 AND revoked_at IS NULL AND purpose=$3
       AND (type <> 'github_token' OR purpose='github_master') FOR SHARE`,
          [id, workspaceId, purpose],
        );
        const proxyOnly = purpose === "github_master" || purpose === "cloudflare_master";
        const [grant] = await tx.query(
          `SELECT id FROM vault_grant WHERE secret_id=$1 AND workspace_id=$2 AND purpose=$3
      AND (($4::uuid IS NULL AND ade) OR ($4 IS NOT NULL AND (bot_id=$4 OR project_id=$5 OR all_bots)))
      LIMIT 1 FOR SHARE`,
          [id, workspaceId, purpose, botId, projectId],
        );
        if (!secret || !grant || (injection && proxyOnly)) {
          await appendAudit(tx, { ...audit, action: injection ? "vault.inject" : "vault.read", result: "denied" });
          return null;
        }
        let value: string;
        try {
          value = await socket("open", secret.id, secret.type, secret.ciphertext);
        } catch {
          await appendAudit(tx, { ...audit, action: "vault.read", result: "failed" });
          return null;
        }
        await appendAudit(tx, { ...audit, action: "vault.read", result: "succeeded" });
        if (caller.kind === "machine" && !credentials.verify(caller.instanceId, caller.credential).ok) return null;
        if (injection) await appendAudit(tx, { ...audit, action: "vault.inject", result: "allowed" });
        return { value, version: secret.version };
      });
    } catch {
      // Nem erros do socket/banco nem o resultado de uma transação abortada atravessam esta fronteira.
      throw new Error("vault_unavailable");
    }
  }
  return {
    resolveForInjection: (caller: Caller, id: string, purpose: Purpose) => resolve(caller, id, purpose, true),
    resolveForProxy: (caller: Caller, id: string, purpose: Purpose) => resolve(caller, id, purpose, false),
  };
}
