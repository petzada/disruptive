/**
 * Conta do dono no bots-server (contrato `docs/contracts/bots-rpc.md` § Conta e dispositivos, spec M2-02).
 *
 * HTTP JSON sob `/api/v1`. A sessão web vai num cookie `__Host-` HttpOnly, Secure e SameSite=Strict, nunca
 * no corpo. Não existe rota de cadastro: o dono nasce só pelo bootstrap local na VPS.
 */

import * as Schema from "effect/Schema";

/** Prefixo das rotas da versão 1. */
export const BOTS_API_PREFIX = "/api/v1";

/** Nome do cookie da sessão web do dono. O prefixo `__Host-` exige Secure, Path=/ e nenhum Domain. */
export const OWNER_SESSION_COOKIE = "__Host-dsr_session";

/** Limites de entrada do login. Fora deles a resposta é `invalid_input`, sem tentar autenticar. */
export const EMAIL_MAX_LENGTH = 254;
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

/** Códigos de erro da versão 1. A UI traduz o código; o corpo nunca traz texto do servidor. */
export const BotsErrorCode = Schema.Literals([
  "invalid_input",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "expired",
  "rate_limited",
  "unavailable",
]);
export type BotsErrorCode = typeof BotsErrorCode.Type;

/** Corpo de toda resposta de erro: `{error:{code, requestId, retryAfterMs?}}`. */
export const BotsErrorBody = Schema.Struct({
  error: Schema.Struct({
    code: BotsErrorCode,
    requestId: Schema.String,
    retryAfterMs: Schema.optionalKey(Schema.Number),
  }),
});
export type BotsErrorBody = typeof BotsErrorBody.Type;

/** `POST /api/v1/session`: entrada. Campos desconhecidos são recusados pelo servidor. */
export const SessionCreateRequest = Schema.Struct({ email: Schema.String, password: Schema.String });
export type SessionCreateRequest = typeof SessionCreateRequest.Type;

/**
 * `POST /api/v1/session`: resposta 201, com o cookie da sessão em `Set-Cookie`. Os erros são 400 `invalid_input`,
 * 401 `unauthenticated` (igual para conta inexistente e senha errada), 403 `forbidden` (origem inválida) e 429
 * `rate_limited` com `retryAfterMs`. `DELETE /api/v1/session` responde 204 e apaga o cookie.
 */
export const SessionCreated = Schema.Struct({ memberId: Schema.String });
export type SessionCreated = typeof SessionCreated.Type;

/** Decodificadores síncronos para validar as respostas no cliente (lançam erro em forma inválida). */
export const decodeBotsErrorBody = Schema.decodeUnknownSync(BotsErrorBody);
export const decodeSessionCreateRequest = Schema.decodeUnknownSync(SessionCreateRequest);
export const decodeSessionCreated = Schema.decodeUnknownSync(SessionCreated);
