import { type AuditActor, appendAudit, lockAuditChain } from "../audit/chain.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { authenticateDevice } from "../devices/store.ts";
import type { CredentialStore } from "../machine/credentials.ts";
import type { Purpose, Secret, VaultSocket } from "./client.ts";

/** Validade offline máxima de um lease da ADE: 7 dias a partir da renovação online. */
export const ADE_LEASE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type Denial = "unauthenticated" | "forbidden" | "not_found" | "unavailable";
type Resolved = { value: string; version: number };

export const checkPurposes = {
  github: "github_master",
  cloudflare: "cloudflare_master",
  anthropic: "environment",
} as const;
type CheckCaller = { kind: "check"; token: string; botId?: string; provider: keyof typeof checkPurposes };

/**
 * Chaves que o próprio servidor lê (chamador `service`, spec M4-07 §Regras de segurança 4; #302). Lista fechada: só o
 * roteador de canais, com a chave do Jev (TypeSafe, finalidade `connector`) e a da Anthropic (a mesma chave reservada
 * de `checkPurposes.anthropic`, finalidade `environment`). O valor nunca vai para bot, log, evento nem resposta.
 */
export const serviceKeys = {
  TYPESAFE_API_KEY: "connector",
  ANTHROPIC_API_KEY: "environment",
} as const satisfies Record<string, Purpose>;
export type ServiceKeyName = keyof typeof serviceKeys;
export type ServiceUse = "router";
export type ServiceCaller = { kind: "service"; workspaceId: string; name: ServiceKeyName; use: ServiceUse };
/** Chave lida: `ref` (`<id>:<versão>`) identifica a chave sem o valor, para o estado de saúde de cada chave. */
export type ServiceKey = { value: string; ref: string };

type ServiceRow = { id: string; type: Secret["type"]; ciphertext: string; version: number };

const SERVICE_SECRET_SQL = `SELECT id, type, ciphertext, version FROM vault_secret
  WHERE workspace_id = $1 AND type = 'api_key' AND lower(name) = lower($2) AND purpose = $3 AND revoked_at IS NULL
  ORDER BY created_at, id LIMIT 1`;

/**
 * Referência (`<id>:<versão>`) da chave de serviço ativa do workspace, sem abrir o valor (só metadados, sem
 * auditoria de leitura). `null`: não há chave.
 */
export async function serviceKeyRef(sql: SqlExecutor, workspaceId: string, name: ServiceKeyName) {
  if (!Object.hasOwn(serviceKeys, name)) return null;
  const [row] = await sql.query<ServiceRow>(SERVICE_SECRET_SQL, [workspaceId, name, serviceKeys[name]]);
  return row ? `${row.id}:${row.version}` : null;
}

export type VaultCaller =
  | { kind: "machine"; instanceId: string; credential: string; runId: string; sessionId: string }
  | { kind: "bot_run"; botId: string; runId: string; sessionId: string }
  | { kind: "ade"; token: string };
type Caller = VaultCaller;
type Identity = { workspaceId: string; actor: AuditActor; projectId: string | null };

async function identify(
  tx: SqlExecutor,
  credentials: CredentialStore,
  caller: Caller | CheckCaller,
): Promise<Identity | Denial> {
  if (caller.kind === "ade" || caller.kind === "check") {
    const device = await authenticateDevice(tx, caller.token);
    if (!device) return "unauthenticated";
    if (caller.kind === "check") {
      return { workspaceId: device.workspaceId, actor: { type: "device", id: device.deviceId }, projectId: null };
    }
    const [desktop] = await tx.query(
      "SELECT id FROM device WHERE id=$1 AND kind='desktop' AND revoked_at IS NULL FOR SHARE",
      [device.deviceId],
    );
    return desktop
      ? { workspaceId: device.workspaceId, actor: { type: "device", id: device.deviceId }, projectId: null }
      : "forbidden";
  }
  let botId: string;
  if (caller.kind === "machine") {
    const auth = credentials.verify(caller.instanceId, caller.credential);
    if (!auth.ok) return "forbidden";
    botId = auth.record.botId;
  } else {
    botId = caller.botId;
  }
  const [scope] = await tx.query<{ workspace_id: string; project_id: string }>(
    `SELECT t.workspace_id,t.project_id FROM bot_turn t
   JOIN bot_project bp USING (workspace_id,bot_id,project_id)
   JOIN bot_session s ON s.workspace_id=t.workspace_id AND s.id=t.session_id
     AND s.bot_id=t.bot_id AND s.project_id=t.project_id AND s.conversation_id=t.conversation_id
   WHERE t.bot_id=$1 AND t.run_id=$2 AND t.session_id=$3 AND t.state='running' AND bp.removed_at IS NULL FOR SHARE`,
    [botId, caller.runId, caller.sessionId],
  );
  return scope
    ? { workspaceId: scope.workspace_id, actor: { type: "bot", id: botId }, projectId: scope.project_id }
    : "forbidden";
}

// Somente o servidor escolhe a finalidade. A credencial e a execução determinam bot e projeto.
export function vaultResolver(client: SqlClient, socket: VaultSocket, credentials: CredentialStore) {
  async function resolve(
    caller: Caller | CheckCaller,
    id: string,
    requested: Purpose | undefined,
    injection: boolean,
  ): Promise<Resolved | Denial> {
    try {
      return await client.transaction(async (tx) => {
        const identity = await identify(tx, credentials, caller);
        if (typeof identity === "string") return identity;
        const { workspaceId, actor, projectId } = identity;
        const botId = caller.kind === "check" ? (caller.botId ?? null) : actor.type === "bot" ? actor.id : null;
        // A mesma linha serializa a leitura com a substituição das concessões, rotação e revogação.
        const [secret] = await tx.query<Pick<Secret, "type" | "ciphertext" | "version" | "id" | "purpose" | "name">>(
          `SELECT id,type,ciphertext,version,purpose,name FROM vault_secret
      WHERE id=$1 AND workspace_id=$2 AND revoked_at IS NULL
       AND (type <> 'github_token' OR purpose='github_master') FOR SHARE`,
          [id, workspaceId],
        );
        const purpose = requested ?? secret?.purpose;
        const audit = { workspaceId, actor, botId, target: `secret:${id}`, purpose: purpose ?? "ade_lease" };
        if (
          !secret ||
          !purpose ||
          secret.purpose !== purpose ||
          (caller.kind === "check" &&
            caller.provider === "anthropic" &&
            (secret.type !== "api_key" || secret.name.toLowerCase() !== "anthropic_api_key"))
        ) {
          await appendAudit(tx, { ...audit, action: injection ? "vault.inject" : "vault.read", result: "denied" });
          return "not_found";
        }
        const proxyOnly = purpose === "github_master" || purpose === "cloudflare_master";
        const [grant] = await tx.query(
          `SELECT id FROM vault_grant WHERE secret_id=$1 AND workspace_id=$2 AND purpose=$3
      AND (($4::uuid IS NULL AND ade) OR ($4 IS NOT NULL AND (bot_id=$4 OR project_id=$5 OR all_bots)))
      LIMIT 1 FOR SHARE`,
          [id, workspaceId, purpose, botId, projectId],
        );
        if (!grant || (injection && proxyOnly)) {
          await appendAudit(tx, { ...audit, action: injection ? "vault.inject" : "vault.read", result: "denied" });
          return "forbidden";
        }
        let value: string;
        try {
          value = await socket("open", secret.id, secret.type, secret.ciphertext);
        } catch {
          await appendAudit(tx, { ...audit, action: "vault.read", result: "failed" });
          return "unavailable";
        }
        await appendAudit(tx, { ...audit, action: "vault.read", result: "succeeded" });
        if (caller.kind === "machine" && !credentials.verify(caller.instanceId, caller.credential).ok)
          return "forbidden";
        if (injection) await appendAudit(tx, { ...audit, action: "vault.inject", result: "allowed" });
        return { value, version: secret.version };
      });
    } catch {
      // Nem erros do socket/banco nem o resultado de uma transação abortada atravessam esta fronteira.
      throw new Error("vault_unavailable");
    }
  }
  const nullable = (result: Resolved | Denial) => (typeof result === "string" ? null : result);
  // Only the native ADE lease may infer purpose from the locked secret row.
  function resolveForProxy(caller: CheckCaller, id: string): Promise<Resolved | Denial>;
  function resolveForProxy(caller: Extract<Caller, { kind: "ade" }>, id: string): Promise<Resolved | Denial>;
  function resolveForProxy(caller: Caller, id: string, purpose: Purpose): Promise<Resolved | null>;
  async function resolveForProxy(caller: Caller | CheckCaller, id: string, purpose?: Purpose) {
    if (caller.kind === "check") return resolve(caller, id, checkPurposes[caller.provider], false);
    if (purpose === undefined && caller.kind !== "ade") return null;
    const result = await resolve(caller, id, purpose, false);
    return purpose === undefined ? result : nullable(result);
  }
  /**
   * Chamador `service`: o servidor lê uma das chaves de {@link serviceKeys} do workspace, sob bloqueio da cadeia de
   * auditoria e com `vault.read` na mesma transação (ator `system:<uso>`). Não depende de concessão a bot: a chave
   * nunca sai do servidor. `null`: não há chave. Falha do cofre ou do banco: `vault_unavailable`.
   */
  async function resolveForService(caller: ServiceCaller): Promise<ServiceKey | null> {
    if (caller.kind !== "service" || !Object.hasOwn(serviceKeys, caller.name)) return null;
    const purpose = serviceKeys[caller.name];
    try {
      return await client
        .transaction(async (tx) => {
          await lockAuditChain(tx, caller.workspaceId);
          const [secret] = await tx.query<ServiceRow>(`${SERVICE_SECRET_SQL} FOR SHARE`, [
            caller.workspaceId,
            caller.name,
            purpose,
          ]);
          if (!secret) return null;
          const audit = {
            workspaceId: caller.workspaceId,
            actor: { type: "system" as const, id: caller.use },
            botId: null,
            action: "vault.read",
            target: `secret:${secret.id}`,
            purpose: `${purpose}.${caller.use}`,
          };
          let value: string;
          try {
            value = await socket("open", secret.id, secret.type, secret.ciphertext);
          } catch {
            await appendAudit(tx, { ...audit, result: "failed" });
            return { failed: true as const };
          }
          await appendAudit(tx, { ...audit, result: "succeeded" });
          return { value, ref: `${secret.id}:${secret.version}` };
        })
        .then((result) => {
          if (result !== null && "failed" in result) throw new Error("vault_unavailable");
          return result;
        });
    } catch {
      throw new Error("vault_unavailable");
    }
  }
  return {
    resolveForService,
    resolveForInjection: (caller: Caller, id: string, purpose: Purpose) =>
      resolve(caller, id, purpose, true).then(nullable),
    resolveForProxy,
  };
}

export type VaultResolver = ReturnType<typeof vaultResolver>;
