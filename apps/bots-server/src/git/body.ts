import { gunzipSync } from "node:zlib";
export const MAX_PUSH = 50 * 1024 * 1024;

export function pushLimit(raw?: string) {
  const limit = raw?.trim() ? Number(raw) : MAX_PUSH;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 128 * 1024 * 1024) throw new Error("GIT_MAX_PUSH_BYTES");
  return limit;
}

export async function readBody(req: Request, max: number) {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (!Number.isSafeInteger(declared) || declared < 0 || declared > max) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (req.body)
    for await (const chunk of req.body) {
      size += chunk.length;
      if (size > max) return null;
      chunks.push(chunk);
    }
  const raw = Buffer.concat(chunks, size);
  if (!req.headers.has("content-encoding")) return raw;
  if (req.headers.get("content-encoding") === "gzip") {
    try {
      return gunzipSync(raw, { maxOutputLength: max });
    } catch {
      return null;
    }
  }
  return null;
}
