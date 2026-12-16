/**
 * Criptografia Web Push (RFC 8291 `aes128gcm` / RFC 8188) e autenticação VAPID (RFC 8292 ES256)
 * implementadas apenas com `node:crypto`, sem dependências externas.
 */
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from "node:crypto";

const AUTH_INFO_PREFIX = Buffer.from("WebPush: info\0", "utf8");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0", "utf8");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0", "utf8");
const DEFAULT_RECORD_SIZE = 4096;
const DEFAULT_VAPID_TTL_SEC = 12 * 60 * 60;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export interface VapidKeyPair {
  /** Chave pública P-256 não comprimida (65 bytes) em base64url (87 caracteres). */
  readonly publicKey: string;
  readonly publicKeyBytes: Buffer;
  readonly privateKey: KeyObject;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function decodeBase64Url(value: string): Buffer | null {
  if (value.length === 0 || !BASE64URL_RE.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  // Recusa caracteres residuais ou padding implícito inválido.
  if (decoded.toString("base64url") !== value) return null;
  return decoded;
}

/** Valida `p256dh` (ponto P-256 não comprimido, 65 bytes começando em 0x04) e retorna os bytes. */
export function parseP256dh(value: string): Buffer | null {
  const bytes = decodeBase64Url(value);
  if (bytes === null || bytes.length !== 65 || bytes[0] !== 0x04) return null;
  try {
    createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: encodeBase64Url(bytes.subarray(1, 33)),
        y: encodeBase64Url(bytes.subarray(33, 65)),
      },
      format: "jwk",
    });
  } catch {
    return null;
  }
  return bytes;
}

/** Valida `auth` (segredo de autenticação do cliente, 16 bytes em base64url). */
export function parseAuthSecret(value: string): Buffer | null {
  const bytes = decodeBase64Url(value);
  if (bytes === null || bytes.length !== 16) return null;
  return bytes;
}

/** Carrega a chave privada VAPID (hex 64 chars ou base64url 43 chars) e deriva a chave pública P-256. */
export function loadVapidKeyPair(rawPrivateKey: string): VapidKeyPair {
  let privateBytes: Buffer;
  if (/^[0-9a-f]{64}$/i.test(rawPrivateKey)) {
    privateBytes = Buffer.from(rawPrivateKey, "hex");
  } else {
    const decoded = decodeBase64Url(rawPrivateKey);
    if (decoded === null || decoded.length !== 32) {
      throw new Error("invalid_vapid_private_key");
    }
    privateBytes = decoded;
  }

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateBytes);
  const publicKeyBytes = Buffer.from(ecdh.getPublicKey());
  if (publicKeyBytes.length !== 65 || publicKeyBytes[0] !== 0x04) {
    throw new Error("invalid_vapid_public_key");
  }

  const privateKey = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: encodeBase64Url(privateBytes),
      x: encodeBase64Url(publicKeyBytes.subarray(1, 33)),
      y: encodeBase64Url(publicKeyBytes.subarray(33, 65)),
    },
    format: "jwk",
  });

  return {
    publicKey: encodeBase64Url(publicKeyBytes),
    publicKeyBytes,
    privateKey,
  };
}

/** Gera um par VAPID P-256 novo (útil em testes). */
export function generateVapidKeyPair(): { privateKeyBase64Url: string; keyPair: VapidKeyPair } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  // `getPrivateKey` omite zeros à esquerda (~1 em 256 chaves), e o formato exige 32 bytes.
  const raw = ecdh.getPrivateKey();
  const privateBytes = Buffer.concat([Buffer.alloc(32 - raw.length), raw]);
  const privateKeyBase64Url = encodeBase64Url(privateBytes);
  return { privateKeyBase64Url, keyPair: loadVapidKeyPair(privateKeyBase64Url) };
}

export interface VapidHeaderInput {
  endpoint: string;
  subject: string;
  keyPair: VapidKeyPair;
  nowSec?: number;
  ttlSec?: number;
}

/** Gera o cabeçalho `Authorization: vapid t=<jwt>, k=<pub>` conforme RFC 8292. */
export function createVapidAuthorization(input: VapidHeaderInput): string {
  const aud = new URL(input.endpoint).origin;
  const nowSec = Math.floor(input.nowSec ?? Date.now() / 1000);
  const ttlSec = input.ttlSec ?? DEFAULT_VAPID_TTL_SEC;
  const header = encodeBase64Url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8"));
  const claims = encodeBase64Url(
    Buffer.from(JSON.stringify({ aud, exp: nowSec + ttlSec, sub: input.subject }), "utf8"),
  );
  const signingInput = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: input.keyPair.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  const jwt = `${signingInput}.${encodeBase64Url(signature)}`;
  return `vapid t=${jwt}, k=${input.keyPair.publicKey}`;
}

/** Verifica um JWT VAPID assinado com a chave pública correspondente (para testes). */
export function verifyVapidJwt(
  jwt: string,
  publicKeyBase64Url: string,
): { aud: string; exp: number; sub: string } | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [headerPart, claimsPart, sigPart] = parts;
  if (!headerPart || !claimsPart || !sigPart) return null;
  const pubBytes = parseP256dh(publicKeyBase64Url);
  const sigBytes = decodeBase64Url(sigPart);
  if (!pubBytes || !sigBytes || sigBytes.length !== 64) return null;
  const pubKey = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: encodeBase64Url(pubBytes.subarray(1, 33)),
      y: encodeBase64Url(pubBytes.subarray(33, 65)),
    },
    format: "jwk",
  });
  const ok = verify(
    "sha256",
    Buffer.from(`${headerPart}.${claimsPart}`, "utf8"),
    { key: pubKey, dsaEncoding: "ieee-p1363" },
    sigBytes,
  );
  if (!ok) return null;
  const claimsBytes = decodeBase64Url(claimsPart);
  if (!claimsBytes) return null;
  return JSON.parse(claimsBytes.toString("utf8")) as { aud: string; exp: number; sub: string };
}

export interface EncryptOptions {
  /** Chave privada efêmera do servidor (32 bytes). Injetável para vetores do RFC 8291. */
  asPrivateKey?: Uint8Array;
  /** Sal de 16 bytes. Injetável para vetores do RFC 8291. */
  salt?: Uint8Array;
  /** Tamanho do registro `rs` no cabeçalho RFC 8188 (padrão 4096). */
  recordSize?: number;
}

/**
 * Cifra um payload de Web Push usando `aes128gcm` (RFC 8291 + RFC 8188).
 * Retorna o corpo binário completo (cabeçalho de 86 bytes + texto cifrado + tag GCM de 16 bytes).
 */
export function encryptWebPushPayload(
  plaintext: Uint8Array,
  uaPublicBase64Url: string,
  authSecretBase64Url: string,
  options: EncryptOptions = {},
): Buffer {
  const uaPublic = parseP256dh(uaPublicBase64Url);
  if (uaPublic === null) throw new Error("invalid_p256dh");
  const authSecret = parseAuthSecret(authSecretBase64Url);
  if (authSecret === null) throw new Error("invalid_auth");

  const ecdh = createECDH("prime256v1");
  if (options.asPrivateKey !== undefined) {
    ecdh.setPrivateKey(Buffer.from(options.asPrivateKey));
  } else {
    ecdh.generateKeys();
  }
  const asPublic = Buffer.from(ecdh.getPublicKey());
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  const salt = options.salt !== undefined ? Buffer.from(options.salt) : randomBytes(16);
  if (salt.length !== 16) throw new Error("invalid_salt");

  const keyInfo = Buffer.concat([AUTH_INFO_PREFIX, uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));

  // Registro único final: plaintext || 0x02 (delimitador de último registro, RFC 8188 §2).
  const padded = Buffer.concat([Buffer.from(plaintext), Buffer.from([0x02])]);
  const recordSize = options.recordSize ?? DEFAULT_RECORD_SIZE;
  if (padded.length + 16 > recordSize) throw new Error("payload_too_large");

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  const tag = cipher.getAuthTag();

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, encrypted, tag]);
}

/** Decifra um corpo `aes128gcm` (RFC 8291) dado o par privado do cliente e `authSecret` (para testes). */
export function decryptWebPushPayload(body: Uint8Array, uaPrivateKey: Uint8Array, authSecretBase64Url: string): Buffer {
  const buf = Buffer.from(body);
  const authSecret = parseAuthSecret(authSecretBase64Url);
  if (authSecret === null) throw new Error("invalid_auth");
  if (buf.length < 21 + 65 + 17) throw new Error("truncated_body");

  const salt = buf.subarray(0, 16);
  const idlen = buf.readUInt8(20);
  if (idlen !== 65) throw new Error("invalid_keyid_length");
  const asPublic = buf.subarray(21, 21 + idlen);
  const ciphertextAndTag = buf.subarray(21 + idlen);
  const ciphertext = ciphertextAndTag.subarray(0, ciphertextAndTag.length - 16);
  const tag = ciphertextAndTag.subarray(ciphertextAndTag.length - 16);

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(uaPrivateKey));
  const uaPublic = Buffer.from(ecdh.getPublicKey());
  const ecdhSecret = ecdh.computeSecret(asPublic);

  const keyInfo = Buffer.concat([AUTH_INFO_PREFIX, uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));

  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  // Remove zeros à direita e o delimitador 0x02 (RFC 8188 §2).
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end--;
  if (end < 0 || padded[end] !== 0x02) throw new Error("invalid_padding");
  return padded.subarray(0, end);
}
