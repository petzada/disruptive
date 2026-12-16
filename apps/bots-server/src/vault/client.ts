import { createConnection } from "node:net";
import type { SqlExecutor } from "../db/client.ts";
import type { vaultSecret } from "../db/schema.ts";

type Secret = typeof vaultSecret.$inferSelect;
type Metadata = Pick<Secret, "id" | "name" | "type" | "version" | "updatedAt">;

export function listSecretMetadata(db: SqlExecutor, workspaceId: string) {
  return db.query<Metadata>(
    'SELECT id, name, type, version, updated_at AS "updatedAt" FROM vault_secret WHERE workspace_id = $1 ORDER BY created_at, id',
    [workspaceId],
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
