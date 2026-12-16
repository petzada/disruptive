import * as Schema from "effect/Schema";
import { type BotsApiTransport, generateIdempotencyKey } from "./api.ts";
import { checkBot } from "./connections.ts";

export const kinds = ["api_key", "github_token", "oauth", "env_bundle", "custom"] as const;
const Metadata = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.Literals(kinds),
  version: Schema.Number,
  access: Schema.Struct({
    botIds: Schema.Array(Schema.String),
    projectIds: Schema.Array(Schema.String),
    allBots: Schema.Boolean,
    ade: Schema.Boolean,
  }),
});
const decode = Schema.decodeUnknownSync(Metadata);
const page = Schema.decodeUnknownSync(
  Schema.Struct({ items: Schema.Array(Metadata), nextCursor: Schema.NullOr(Schema.String) }),
);
export type Secret = typeof Metadata.Type;
export type Access = Secret["access"];
export type Vault = ReturnType<typeof createVault>;

// Only decoded metadata crosses into Solid. Never retain a request for retry.
export function createVault(send: BotsApiTransport) {
  const write = async (method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown) =>
    (await send({ method, path, idempotencyKey: generateIdempotencyKey(), ...(body === undefined ? {} : { body }) }))
      .body;
  return {
    async missing(botId: string) {
      const providers = ["github", "cloudflare", "anthropic"] as const;
      const states = await Promise.all(
        providers.map((provider) => checkBot(send, provider, botId).catch(() => "unavailable")),
      );
      return providers.filter((_, index) => states[index] === "absent");
    },
    async list() {
      const items: Secret[] = [];
      const seen = new Set<string>();
      let path = "/secrets";
      while (!seen.has(path)) {
        seen.add(path);
        const result = page((await send({ method: "GET", path })).body);
        items.push(...result.items);
        if (result.nextCursor === null) return items;
        path = `/secrets?after=${encodeURIComponent(result.nextCursor)}`;
      }
      throw new Error("protocol");
    },
    async create(name: string, type: Secret["type"], access: Access, value: string) {
      return decode(await write("POST", "/secrets", { name, type, access, value }));
    },
    async patch(item: Secret, change: { value: string } | { access: Access }) {
      return decode(
        await write("PATCH", `/secrets/${encodeURIComponent(item.id)}`, { version: item.version, ...change }),
      );
    },
    async remove(id: string) {
      await write("DELETE", `/secrets/${encodeURIComponent(id)}`);
    },
    async resolve(id: string, item: Secret, access: Access) {
      await write("POST", `/key-requests/${encodeURIComponent(id)}/resolve`, {
        secretId: item.id,
        access,
        version: item.version,
      });
    },
  };
}
