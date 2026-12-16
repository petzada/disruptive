import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CREDENTIAL_TTL_MS, type CredentialStore } from "../machine/credentials.ts";
import { normalizeAddress } from "../machine/socket.ts";

export type GitScope = {
  workspaceId: string;
  botId: string;
  projectId: string;
  runId: string;
  sessionId: string;
  revision: string;
};
export type Claims = GitScope & { instanceId: string; issuedAt: number; expiresAt: number };

export class GitCredentials {
  private readonly key = randomBytes(32);
  constructor(
    private readonly store: CredentialStore,
    private readonly now: () => number = Date.now,
  ) {}
  private sign(body: string) {
    return createHmac("sha256", this.key).update(`git_proxy.${body}`).digest("base64url");
  }
  private active(id: string, botId: string, address: string) {
    const record = this.store.get(id);
    return record?.state === "active" &&
      record.botId === botId &&
      record.address &&
      normalizeAddress(record.address) === normalizeAddress(address) &&
      record.expiresAt > this.now()
      ? record
      : null;
  }
  authenticate(id: string, credential: string, address: string) {
    const auth = this.store.verify(id, credential);
    return auth.ok ? this.active(id, auth.record.botId, address) : null;
  }
  issue(scope: GitScope, instanceId: string, address: string) {
    const record = this.active(instanceId, scope.botId, address);
    if (!record) return null;
    const issuedAt = this.now();
    const expiresAt = Math.min(record.expiresAt, issuedAt + CREDENTIAL_TTL_MS);
    const body = Buffer.from(JSON.stringify({ ...scope, instanceId, issuedAt, expiresAt })).toString("base64url");
    return { token: `${body}.${this.sign(body)}`, expiresAt };
  }
  verify(token: string, address: string): Claims | null {
    const [body, mac, ...extra] = token.split(".");
    if (
      !body ||
      !mac ||
      extra.length ||
      body.length > 2048 ||
      !/^[\w-]{43}$/.test(mac) ||
      !timingSafeEqual(Buffer.from(mac), Buffer.from(this.sign(body)))
    )
      return null;
    // Only this process can sign a payload.
    const c: Claims = JSON.parse(Buffer.from(body, "base64url").toString());
    const record = this.active(c.instanceId, c.botId, address);
    return record &&
      c.issuedAt <= this.now() &&
      c.expiresAt > this.now() &&
      c.expiresAt <= record.expiresAt &&
      c.expiresAt - c.issuedAt <= CREDENTIAL_TTL_MS
      ? c
      : null;
  }
}
