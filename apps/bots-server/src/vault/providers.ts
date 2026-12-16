import {
  type ConnectionState,
  githubScopes,
  type RemoteProvider,
} from "../../../../packages/contracts/src/connections.ts";

export const endpoints = {
  github: "https://api.github.com/user",
  anthropic: "https://api.anthropic.com/v1/models?limit=1",
  cloudflare: "https://api.cloudflare.com/client/v4/user/tokens/verify",
};
export type RequestProvider = (url: string, init: RequestInit) => Promise<Response>;

export async function probe(
  provider: Exclude<RemoteProvider, "claude">,
  value: string | undefined,
  request: RequestProvider = fetch,
): Promise<ConnectionState> {
  if (!value?.trim()) return "absent";
  if (!/^[!-~]+$/.test(value)) return "invalid";
  try {
    const headers: Record<string, string> =
      provider === "anthropic"
        ? { "x-api-key": value, "anthropic-version": "2023-06-01" }
        : { authorization: `Bearer ${value}` };
    const response = await request(endpoints[provider], {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 401) return "invalid";
    if (
      response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"))
    )
      return "unavailable";
    if (provider === "cloudflare" && [200, 400, 403].includes(response.status)) {
      const body = (await response.json().catch(() => null)) as {
        success?: boolean;
        result?: { status?: string };
        errors?: { code: number }[];
      } | null;
      if (body?.errors?.some((e) => [1000, 6003, 6111, 9109].includes(e.code))) return "invalid";
      if (response.status === 403) return "missing_scope";
      if (body?.success === false || ["disabled", "expired", "revoked"].includes(body?.result?.status ?? ""))
        return "invalid";
      return body?.success === true && body.result?.status === "active" ? "ok" : "unavailable";
    }
    if (response.status === 403) return "missing_scope";
    if (response.status !== 200) return "unavailable";
    if (provider === "github") {
      await response.body?.cancel();
      return githubScopes(response.headers);
    }
    const body = (await response.json()) as { data?: unknown };
    return Array.isArray(body.data) ? "ok" : "unavailable";
  } catch {
    return "unavailable";
  }
}
