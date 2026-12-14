import { createHmac, randomInt } from "node:crypto";
import { hashToken, newSessionToken, type OwnerSession } from "../auth/session.ts";
import type { SqlClient } from "../db/client.ts";

// Mesmos valores de `packages/contracts/src/bots/devices.ts`; um teste confere. O servidor não importa o pacote
// de contratos para a imagem não levar o Effect.
export const PAIRING_CODE_PATTERN = /^[0-9]{8}$/;
export const PAIRING_TTL_MS = 5 * 60 * 1000;
export const PAIRING_MAX_ATTEMPTS = 5;
export const DEVICE_LABEL_MAX_LENGTH = 60;

export type DeviceKind = "desktop" | "pwa";

/**
 * Resumo do código de pareamento: HMAC-SHA256 com uma chave que só existe na memória do processo. Um código de
 * oito dígitos com SHA-256 puro sairia por força bruta de uma cópia do banco; com a chave fora do banco, não.
 */
export class PairingCodeHasher {
  private readonly key: Uint8Array;

  constructor(key: Uint8Array = crypto.getRandomValues(new Uint8Array(32))) {
    this.key = key;
  }

  digest(code: string): Uint8Array {
    return new Uint8Array(createHmac("sha256", this.key).update(code, "utf8").digest());
  }
}

/** Oito dígitos uniformes (zeros à esquerda contam). */
export function newPairingCode(): string {
  return String(randomInt(0, 100_000_000)).padStart(8, "0");
}

export interface PairingOptions {
  ttlMs: number;
  maxAttempts: number;
}

export const DEFAULT_PAIRING: PairingOptions = { ttlMs: PAIRING_TTL_MS, maxAttempts: PAIRING_MAX_ATTEMPTS };

/**
 * Emite um desafio para a sessão do dono. O desafio ativo anterior da mesma sessão deixa de valer, e os vencidos
 * são encerrados. O código só existe no retorno. A linha da sessão é travada antes de tudo: emissões simultâneas da
 * mesma sessão esperam uma pela outra, e a segunda encerra o desafio da primeira, então sobra um só ativo.
 * Retorna `undefined` se a sessão foi encerrada no meio do caminho.
 */
export async function createPairing(
  client: SqlClient,
  session: OwnerSession,
  hasher: PairingCodeHasher,
  options: PairingOptions = DEFAULT_PAIRING,
): Promise<{ code: string; expiresAt: string } | undefined> {
  return client.transaction(async (tx) => {
    const [locked] = await tx.query<{ id: string }>(
      `SELECT id FROM web_session
        WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()
        FOR UPDATE`,
      [session.sessionId],
    );
    if (locked === undefined) return undefined;
    await tx.query(
      `UPDATE pairing_challenge SET consumed_at = now()
        WHERE consumed_at IS NULL AND (expires_at <= now() OR session_id = $1)`,
      [session.sessionId],
    );
    await tx.query("DELETE FROM pairing_challenge WHERE expires_at < now() - interval '1 day'");
    for (let attempt = 0; attempt < 10; attempt++) {
      const code = newPairingCode();
      const rows = await tx.query<{ expires_at: Date | string }>(
        `INSERT INTO pairing_challenge (workspace_id, member_id, session_id, code_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + ($5::bigint * interval '1 millisecond'))
         ON CONFLICT (code_hash) WHERE consumed_at IS NULL DO NOTHING
         RETURNING expires_at`,
        [session.workspaceId, session.memberId, session.sessionId, hasher.digest(code), options.ttlMs],
      );
      const row = rows[0];
      if (row !== undefined) return { code, expiresAt: toIso(row.expires_at) };
    }
    throw new Error("pairing_code_collision");
  });
}

export type ClaimResult = { ok: true; deviceId: string; token: string; workspaceId: string } | { ok: false };

/**
 * Troca um código por um dispositivo novo, numa transação. O desafio é consumido por um `UPDATE` condicional:
 * entre pedidos simultâneos com o mesmo código, só um encontra a linha ainda livre. Código errado conta como
 * tentativa em todos os desafios ativos (o MVP tem um workspace), e um desafio com `maxAttempts` erros deixa de
 * valer. Código certo de desafio vencido, usado, esgotado ou de sessão encerrada também falha, sem distinção.
 */
export async function claimPairing(
  client: SqlClient,
  hasher: PairingCodeHasher,
  input: { code: string; label: string; kind: DeviceKind },
  options: PairingOptions = DEFAULT_PAIRING,
): Promise<ClaimResult> {
  const codeHash = hasher.digest(input.code);
  return client.transaction(async (tx) => {
    const [challenge] = await tx.query<{ id: string; workspace_id: string; member_id: string }>(
      `UPDATE pairing_challenge p SET consumed_at = now()
         FROM web_session s
        WHERE p.code_hash = $1
          AND p.consumed_at IS NULL
          AND p.expires_at > now()
          AND p.failed_attempts < $2
          AND s.id = p.session_id AND s.revoked_at IS NULL AND s.expires_at > now()
        RETURNING p.id, p.workspace_id, p.member_id`,
      [codeHash, options.maxAttempts],
    );
    if (challenge === undefined) {
      // Conta o erro e encerra o que esgotou. O desafio deste código (se existir e só estiver vencido) também.
      await tx.query(
        `UPDATE pairing_challenge
            SET failed_attempts = failed_attempts + 1,
                consumed_at = CASE WHEN failed_attempts + 1 >= $1 OR expires_at <= now() THEN now() END
          WHERE consumed_at IS NULL`,
        [options.maxAttempts],
      );
      return { ok: false } as const;
    }
    const token = newSessionToken();
    const [device] = await tx.query<{ id: string }>(
      `INSERT INTO device (workspace_id, member_id, label, kind, token_hash)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [challenge.workspace_id, challenge.member_id, input.label, input.kind, hashToken(token)],
    );
    if (device === undefined) throw new Error("device_insert");
    await tx.query("UPDATE pairing_challenge SET device_id = $1 WHERE id = $2", [device.id, challenge.id]);
    return { ok: true, deviceId: device.id, token, workspaceId: challenge.workspace_id } as const;
  });
}

/** Normaliza o nome do dispositivo: apara e recusa vazio, longo ou com caractere de controle. */
export function normalizeDeviceLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  if (label.length < 1 || label.length > DEVICE_LABEL_MAX_LENGTH || /\p{Cc}/u.test(label)) return null;
  return label;
}

export function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}
