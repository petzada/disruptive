import { createConnection } from "node:net";
import type { SqlExecutor } from "../db/client.ts";
import type { vaultSecret } from "../db/schema.ts";

export type Secret = typeof vaultSecret.$inferSelect;
export type Purpose = NonNullable<Secret["purpose"]>;
export type VaultSocket = ReturnType<typeof vaultClient>;
export type Access = { botIds: string[]; projectIds: string[]; allBots: boolean; ade: boolean };
type Metadata = Pick<Secret, "id" | "name" | "type" | "version" | "updatedAt"> & { access: Access };

export function listSecretMetadata(
  db: SqlExecutor,
  workspaceId: string,
  page: { id?: string; after?: string; limit?: number } = {},
) {
  return db.query<Metadata>(
    `SELECT s.id, s.name, s.type, s.version, s.updated_at AS "updatedAt",
      (SELECT json_build_object(
        'botIds', coalesce(json_agg(bot_id ORDER BY bot_id) FILTER (WHERE bot_id IS NOT NULL),'[]'),
        'projectIds', coalesce(json_agg(project_id ORDER BY project_id) FILTER (WHERE project_id IS NOT NULL),'[]'),
        'allBots', coalesce(bool_or(all_bots),false), 'ade', coalesce(bool_or(ade),false))
       FROM vault_grant g WHERE g.secret_id=s.id AND g.purpose=s.purpose) AS access
     FROM vault_secret s WHERE s.workspace_id=$1 AND s.revoked_at IS NULL
       AND ($2::uuid IS NULL OR s.id=$2)
       AND ($3::uuid IS NULL OR (s.created_at,s.id) >
         (SELECT created_at,id FROM vault_secret WHERE workspace_id=$1 AND id=$3))
     ORDER BY s.created_at,s.id LIMIT $4`,
    [workspaceId, page.id ?? null, page.after ?? null, page.limit ?? null],
  );
}

export function vaultClient(path = "/run/disruptive-vault/vault.sock") {
  return (op: "seal" | "open", id: string, purpose: Secret["type"], data: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = createConnection(path);
      const fail = () => {
        socket.destroy();
        reject(new Error("vault_unavailable"));
      };
      const chunks: Buffer[] = [];
      let size = 0;
      socket.setTimeout(10_000, fail);
      socket.on("error", fail);
      socket.once("connect", () => socket.write(`${JSON.stringify({ op, id, purpose, data })}\n`));
      socket.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) return fail();
        chunks.push(chunk);
      });
      socket.once("end", () => {
        try {
          const reply = JSON.parse(Buffer.concat(chunks).toString());
          if (typeof reply.data !== "string") return fail();
          resolve(reply.data);
        } catch {
          fail();
        }
      });
    });
}
