/**
 * Ephemeral instance credentials of the machine channel (ADR 0004: "credencial de 6 h, revogável"; contract §Canal de
 * máquina). One credential per container instance, bound to that instance and its bot, kept only in memory and only
 * as a SHA-256 digest: after a restart every credential is gone and the supervisor replaces the instances.
 *
 * A credential starts `pending` and becomes `active` only after the launcher confirmed the container is isolated
 * ("só liberar o runner com isolamento ativo"). `hello` with a pending credential waits for that, a revoked, expired or
 * unknown one is refused, and one presented by another instance is an identity swap.
 */
import { createHash, randomBytes } from "node:crypto";

/** ADR 0004: six hours. */
export const CREDENTIAL_TTL_MS = 6 * 60 * 60 * 1000;
/** Revoked and expired records are forgotten this long after they stopped being valid. */
const FORGET_AFTER_MS = 10 * 60 * 1000;

export type CredentialState = "pending" | "active" | "revoked";

export interface InstanceRecord {
  readonly instanceId: string;
  readonly botId: string;
  readonly expiresAt: number;
  state: CredentialState;
  revokedAt?: number;
  /** Address of the container on its bot network, known once active. */
  address?: string;
}

export type VerifyFailure = "unknown" | "expired" | "revoked" | "pending" | "identity";
export type VerifyResult = { ok: true; record: InstanceRecord } | { ok: false; reason: VerifyFailure };

const digest = (credential: string) => createHash("sha256").update(credential, "utf8").digest("hex");

export class CredentialStore {
  private readonly byDigest = new Map<string, InstanceRecord>();
  private readonly byInstance = new Map<string, { record: InstanceRecord; digest: string }>();
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = CREDENTIAL_TTL_MS,
  ) {}

  /** A new pending credential for a new instance of `botId`. The value is returned once and never stored. */
  issue(botId: string): { instanceId: string; credential: string; expiresAt: number } {
    this.prune();
    const instanceId = crypto.randomUUID();
    const credential = randomBytes(32).toString("base64url");
    const record: InstanceRecord = { instanceId, botId, expiresAt: this.now() + this.ttlMs, state: "pending" };
    const d = digest(credential);
    this.byDigest.set(d, record);
    this.byInstance.set(instanceId, { record, digest: d });
    return { instanceId, credential, expiresAt: record.expiresAt };
  }

  /** The launcher confirmed the instance runs isolated at `address`. */
  activate(instanceId: string, address: string): void {
    const entry = this.byInstance.get(instanceId);
    if (entry?.record.state !== "pending") return;
    entry.record.state = "active";
    entry.record.address = address;
    this.wake(instanceId);
  }

  revoke(instanceId: string): void {
    const entry = this.byInstance.get(instanceId);
    if (!entry || entry.record.state === "revoked") return;
    entry.record.state = "revoked";
    entry.record.revokedAt = this.now();
    this.wake(instanceId);
  }

  /** Revokes every credential of a bot. Returns the instances that were still valid. */
  revokeBot(botId: string): string[] {
    const revoked: string[] = [];
    for (const { record } of this.byInstance.values()) {
      if (record.botId !== botId || record.state === "revoked") continue;
      this.revoke(record.instanceId);
      revoked.push(record.instanceId);
    }
    return revoked;
  }

  /** Instances still able to connect (pending or active, unexpired). Ids only, never credentials. */
  liveInstances(): string[] {
    const now = this.now();
    const ids: string[] = [];
    for (const { record } of this.byInstance.values())
      if (record.state !== "revoked" && now < record.expiresAt) ids.push(record.instanceId);
    return ids;
  }

  get(instanceId: string): InstanceRecord | undefined {
    return this.byInstance.get(instanceId)?.record;
  }

  verify(instanceId: string, credential: string): VerifyResult {
    const record = this.byDigest.get(digest(credential));
    if (!record) return { ok: false, reason: "unknown" };
    if (record.instanceId !== instanceId) return { ok: false, reason: "identity" };
    if (record.state === "revoked") return { ok: false, reason: "revoked" };
    if (this.now() >= record.expiresAt) return { ok: false, reason: "expired" };
    if (record.state === "pending") return { ok: false, reason: "pending" };
    return { ok: true, record };
  }

  /** Resolves when the instance leaves `pending` (activated or revoked) or after `timeoutMs`. */
  settled(instanceId: string, timeoutMs: number): Promise<void> {
    const record = this.get(instanceId);
    if (record?.state !== "pending") return Promise.resolve();
    return new Promise((resolve) => {
      const set = this.waiters.get(instanceId) ?? new Set();
      this.waiters.set(instanceId, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      set.add(done);
    });
  }

  private wake(instanceId: string): void {
    const set = this.waiters.get(instanceId);
    if (!set) return;
    this.waiters.delete(instanceId);
    for (const done of [...set]) done();
  }

  private prune(): void {
    const now = this.now();
    for (const [instanceId, { record, digest: d }] of this.byInstance) {
      const deadSince = record.state === "revoked" ? (record.revokedAt ?? now) : record.expiresAt;
      // A forgotten credential reads as `unknown`: still refused.
      if (now >= deadSince + FORGET_AFTER_MS) {
        this.byInstance.delete(instanceId);
        this.byDigest.delete(d);
      }
    }
  }
}
