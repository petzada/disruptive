/**
 * Pareamento e dispositivos no bots-server (contrato `docs/contracts/bots-rpc.md` § Conta e dispositivos, spec
 * M2-02, issue #159).
 *
 * - `POST /api/v1/pairings` (sessão web do dono): 201 {@link PairingCreated}. Novo desafio substitui o anterior da
 *   mesma sessão. O QR é desenhado localmente pela página com {@link PairingQr}; nada sai para serviço externo.
 * - `POST /api/v1/devices` (sem sessão, com o código): 201 {@link DeviceCreated}, com o token uma única vez.
 *   Código errado, vencido, já usado ou esgotado dá sempre 401 `unauthenticated`. Recomeçar o pareamento se a
 *   resposta se perder: a emissão de credenciais não guarda resposta reproduzível.
 * - `GET /api/v1/devices` (dono ou dispositivo): 200 {@link DeviceList}, paginada por `?after=&limit=`.
 * - `DELETE /api/v1/devices/:id` (dono ou dispositivo): 204. Encerra na hora o token, os tickets e os WebSockets.
 *
 * Dispositivos usam `Authorization: Bearer <token>`. Nunca enviar credencial na URL.
 */

import * as Schema from "effect/Schema";

/** Código de pareamento: string de exatamente oito dígitos (zeros à esquerda contam). */
export const PAIRING_CODE_LENGTH = 8;
export const PAIRING_CODE_PATTERN = /^[0-9]{8}$/;
/** Validade do desafio e tentativas erradas que ele aguenta. O servidor pode configurar outros valores. */
export const PAIRING_TTL_MS = 5 * 60 * 1000;
export const PAIRING_MAX_ATTEMPTS = 5;
/** Nome do dispositivo, aparado, sem caracteres de controle. */
export const DEVICE_LABEL_MAX_LENGTH = 60;
/** Página padrão e máxima das listas. */
export const LIST_DEFAULT_LIMIT = 50;
export const LIST_MAX_LIMIT = 100;

export const PairingCode = Schema.String.check(Schema.isPattern(PAIRING_CODE_PATTERN));
export type PairingCode = typeof PairingCode.Type;

/** `POST /api/v1/pairings`: resposta 201. `expiresAt` em ISO 8601 UTC. */
export const PairingCreated = Schema.Struct({ code: PairingCode, expiresAt: Schema.String });
export type PairingCreated = typeof PairingCreated.Type;

/**
 * Conteúdo do QR local: `{version:1, origin, code}`. `origin` é a origem HTTPS da web do dono. O cliente mostra a
 * origem e pede confirmação antes de enviar o código a ela.
 */
export const PairingQr = Schema.Struct({
  version: Schema.Literal(1),
  origin: Schema.String,
  code: PairingCode,
});
export type PairingQr = typeof PairingQr.Type;

export const DeviceKind = Schema.Literals(["desktop", "pwa"]);
export type DeviceKind = typeof DeviceKind.Type;

/** `POST /api/v1/devices`: entrada. Campos desconhecidos são recusados pelo servidor. */
export const DeviceCreateRequest = Schema.Struct({
  code: PairingCode,
  label: Schema.String,
  kind: DeviceKind,
});
export type DeviceCreateRequest = typeof DeviceCreateRequest.Type;

/** `POST /api/v1/devices`: resposta 201. O token só existe nesta resposta; guardar no cofre ou no IndexedDB. */
export const DeviceCreated = Schema.Struct({ deviceId: Schema.String, token: Schema.String });
export type DeviceCreated = typeof DeviceCreated.Type;

/** Item de `GET /api/v1/devices`. `lastSeenAt` é omitido enquanto o dispositivo nunca foi visto. */
export const DeviceSummary = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  kind: DeviceKind,
  lastSeenAt: Schema.optionalKey(Schema.String),
});
export type DeviceSummary = typeof DeviceSummary.Type;

export const DeviceList = Schema.Struct({
  items: Schema.Array(DeviceSummary),
  nextCursor: Schema.NullOr(Schema.String),
});
export type DeviceList = typeof DeviceList.Type;

/** Normaliza o nome do dispositivo como o servidor: apara e recusa vazio, longo ou com caractere de controle. */
export function normalizeDeviceLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  if (label.length < 1 || label.length > DEVICE_LABEL_MAX_LENGTH || /\p{Cc}/u.test(label)) return null;
  return label;
}

/** Origem aceita no QR: só `https://host[:porta]`, na forma canônica, sem caminho nem credenciais. */
export function isPairingOrigin(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.username === "" && url.password === "" && url.origin === value;
}

/** Texto do QR para um desafio. Lança erro se a origem ou o código não tiverem a forma do contrato. */
export function encodePairingQr(origin: string, code: string): string {
  if (!isPairingOrigin(origin)) throw new Error("origem de pareamento inválida");
  const payload = Schema.decodeUnknownSync(PairingQr)({ version: 1, origin, code });
  return JSON.stringify({ version: payload.version, origin: payload.origin, code: payload.code });
}

/** Lê o texto de um QR. Retorna `null` para qualquer conteúdo fora do contrato (o QR é conteúdo externo). */
export function decodePairingQr(text: string): PairingQr | null {
  if (text.length > 512) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const keys = Object.keys(raw).sort().join(",");
  if (keys !== "code,origin,version") return null;
  try {
    const payload = Schema.decodeUnknownSync(PairingQr)(raw);
    return isPairingOrigin(payload.origin) ? payload : null;
  } catch {
    return null;
  }
}

export const decodePairingCreated = Schema.decodeUnknownSync(PairingCreated);
export const decodeDeviceCreateRequest = Schema.decodeUnknownSync(DeviceCreateRequest);
export const decodeDeviceCreated = Schema.decodeUnknownSync(DeviceCreated);
export const decodeDeviceList = Schema.decodeUnknownSync(DeviceList);
