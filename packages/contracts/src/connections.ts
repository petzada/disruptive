import * as Schema from "effect/Schema";

export const ConnectionState = Schema.Literals(["absent", "invalid", "missing_scope", "unavailable", "ok"]);
export type ConnectionState = typeof ConnectionState.Type;
export const LocalProvider = Schema.Literals(["pairing", "claude", "github"]);
export const RemoteProvider = Schema.Literals(["github", "cloudflare", "anthropic", "claude"]);
export type RemoteProvider = typeof RemoteProvider.Type;
export const ConnectionCheck = Schema.Struct({
  secretId: Schema.optional(Schema.String.check(Schema.isUUID())),
  botId: Schema.optional(Schema.String.check(Schema.isUUID())),
});
export const ConnectionResult = Schema.Struct({
  provider: RemoteProvider,
  state: ConnectionState,
  checkedAt: Schema.String,
});
export const decodeCheck = Schema.decodeUnknownOption(ConnectionCheck, { onExcessProperty: "error" });
export const isState = Schema.is(ConnectionState);
export const isProvider = Schema.is(RemoteProvider);

export function claudeLogin(stdout: string, code: number): ConnectionState {
  try {
    const status = JSON.parse(stdout);
    if (status?.error === "permission_denied" || status?.error === "insufficient_scope") return "missing_scope";
    if (status?.error === "authentication_failed" || status?.error === "invalid_token") return "invalid";
    if (status?.loggedIn === false) return "absent";
    if (status?.loggedIn === true) return code === 0 ? "ok" : "invalid";
  } catch {}
  return "unavailable";
}

export function githubScopes(headers: Headers): ConnectionState {
  const scopes = new Set(
    headers
      .get("x-oauth-scopes")
      ?.split(",")
      .map((s) => s.trim()),
  );
  return scopes.has("repo") &&
    scopes.has("workflow") &&
    ["read:org", "write:org", "admin:org"].some((s) => scopes.has(s))
    ? "ok"
    : "missing_scope";
}
