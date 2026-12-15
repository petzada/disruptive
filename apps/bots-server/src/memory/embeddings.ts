export interface MemoryScope {
  workspaceId: string;
  botId: string;
  projectId: string;
}

export interface Embeddings {
  embed(scope: MemoryScope, input: string): Promise<unknown>;
}

/** O Vault resolve a autorização do escopo e do destino juntos (M2-08). */
export function bgeM3(
  authorize: (scope: MemoryScope) => Promise<{ endpoint: string; key: string } | undefined>,
  http: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Embeddings {
  return {
    async embed(scope, input) {
      const grant = await authorize(scope);
      if (!grant?.key.trim() || new URL(grant.endpoint).protocol !== "https:") return null;
      const response = await http(grant.endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${grant.key}` },
        body: JSON.stringify({ model: "BAAI/bge-m3", input: [redact(input)] }),
      });
      if (!response.ok) return null;
      const { data } = (await response.json()) as { data?: { index: number; embedding: unknown }[] };
      return Array.isArray(data) && data.length === 1 && data[0]?.index === 0 ? data[0].embedding : null;
    },
  };
}

export function redact(value: string): string {
  return value
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, "[oculto]")
    .replace(/\b(?:bearer|basic)\s+\S+/gi, "[oculto]")
    .replace(
      /\b(?:[\w-]{0,100}(?:api[_ -]?key|token|secret|password|passwd|senha|segredo|authorization|cookie))["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\r\n]+)/gi,
      "[oculto]",
    )
    .replace(
      /\b(?:sk-[\w-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+|xox[baprs]-[\w-]+)/g,
      "[oculto]",
    )
    .replace(/:\/\/[^/\s@]+@/g, "://[oculto]@");
}

export async function vectorFor(provider: Embeddings | undefined, scope: MemoryScope, text: string) {
  if (!provider) return null;
  try {
    const values = await provider.embed(scope, redact(text));
    if (
      !Array.isArray(values) ||
      values.length !== 1024 ||
      !values.every((v) => Number.isFinite(v) && Math.abs(v) <= 1e15) ||
      !values.some((v) => Math.abs(v) > 1e-15)
    )
      return null;
    return JSON.stringify(values);
  } catch {
    // Não propagar erros do provedor com dados ou credenciais da requisição.
    return null;
  }
}
