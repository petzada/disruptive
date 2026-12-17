/**
 * Contas de e-mail IMAP/SMTP por projeto de bots (spec M4-02 [4.2.1]; docs/contracts/bots-rpc.md §M4 · E-mail).
 *
 * A senha de app entra pelo cartão de chave direto no Vault (`POST /secrets`, finalidade `connector`, concessão ao
 * projeto) e a conta guarda só o `secretId`, que nunca volta numa resposta. IMAP só na 993 com TLS implícito; SMTP na
 * 465 (TLS implícito) ou na 587 (STARTTLS obrigatório). O teste de conexão devolve um código curto, nunca texto do
 * provedor.
 */
import * as Schema from "effect/Schema";

export const MAIL_LABEL_MAX = 60;
export const MAIL_ADDRESS_MAX = 254;
export const MAIL_HOST_MAX = 253;
export const MAIL_IMAP_PORT = 993;
/** Destinatários permitidos por bot e conta (`PUT /mail-accounts/:id/bots/:botId`). */
export const MAIL_RECIPIENTS_MAX = 50;
/**
 * Mesmo padrão do `CHECK` de `mail_recipient_scope.pattern` (migração 0020): endereço exato ou `@dominio` exato, sem
 * curinga de subdomínio. O servidor grava em minúsculas.
 */
export const MAIL_RECIPIENT_PATTERN = /^([^@\s]+@[a-z0-9.-]+\.[a-z]{2,}|@[a-z0-9.-]+\.[a-z]{2,})$/;

export const MailAccountState = Schema.Literals(["unchecked", "ok", "invalid", "unavailable", "disabled"]);
export type MailAccountState = typeof MailAccountState.Type;
/** Por que o último teste falhou: senha recusada, TLS, servidor fora, prazo ou host recusado pela saída protegida. */
export const MailCheckErrorCode = Schema.Literals(["auth_failed", "tls_failed", "unreachable", "timeout", "blocked"]);
export type MailCheckErrorCode = typeof MailCheckErrorCode.Type;
export const MailSmtpPort = Schema.Literals([465, 587]);
export type MailSmtpPort = typeof MailSmtpPort.Type;

const Version = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 }));
/** `version` de um acesso: `0` cria a linha (ainda não gravada). */
const AccessVersion = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2147483647 }));
const Uuid = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i));
// biome-ignore lint/suspicious/noControlCharactersInRegex: recusa caracteres de controle e espaços em campos de conexão.
const CONTROL = /[\u0000-\u001f\u007f]/;
const Label = Schema.String.check(
  Schema.makeFilter((label) => {
    const trimmed = label.trim();
    return trimmed.length >= 1 && trimmed.length <= MAIL_LABEL_MAX && !CONTROL.test(label);
  }),
);
const Address = Schema.String.check(
  Schema.makeFilter(
    (address) =>
      address.length <= MAIL_ADDRESS_MAX && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address.trim()) && !CONTROL.test(address),
  ),
);
const Host = Schema.String.check(
  Schema.makeFilter((host) => host.trim().length >= 1 && host.length <= MAIL_HOST_MAX && !CONTROL.test(host)),
);
const Username = Schema.String.check(
  Schema.makeFilter((name) => name.length >= 1 && name.length <= MAIL_ADDRESS_MAX && !CONTROL.test(name)),
);

/** Conta como a API devolve: sem senha e sem `secretId`. */
export const MailAccount = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  label: Schema.String,
  address: Schema.String,
  imapHost: Schema.String,
  imapPort: Schema.Literal(MAIL_IMAP_PORT),
  smtpHost: Schema.String,
  smtpPort: MailSmtpPort,
  username: Schema.String,
  state: MailAccountState,
  /** Código do último teste que falhou (`state` `invalid` ou `unavailable`). */
  errorCode: Schema.optionalKey(MailCheckErrorCode),
  lastCheckedAt: Schema.optionalKey(Schema.String),
  version: Schema.Int,
  updatedAt: Schema.String,
});
export type MailAccount = typeof MailAccount.Type;

export const MailAccountList = Schema.Struct({
  items: Schema.Array(MailAccount),
  nextCursor: Schema.NullOr(Schema.String),
});
export type MailAccountList = typeof MailAccountList.Type;

/** `POST /projects/:projectId/mail-accounts`. A conta nasce `unchecked`; o teste é `POST /mail-accounts/:id/check`. */
export const MailAccountCreateRequest = Schema.Struct({
  label: Label,
  address: Address,
  imapHost: Host,
  smtpHost: Host,
  smtpPort: MailSmtpPort,
  username: Username,
  secretId: Uuid,
});
export type MailAccountCreateRequest = typeof MailAccountCreateRequest.Type;

/**
 * `PATCH /mail-accounts/:id`. Trocar host, porta, usuário ou segredo volta a conta para `unchecked`. `enabled: false`
 * desliga (`disabled`); `true` volta para `unchecked`.
 */
export const MailAccountPatchRequest = Schema.Struct({
  version: Version,
  label: Schema.optionalKey(Label),
  imapHost: Schema.optionalKey(Host),
  smtpHost: Schema.optionalKey(Host),
  smtpPort: Schema.optionalKey(MailSmtpPort),
  username: Schema.optionalKey(Username),
  secretId: Schema.optionalKey(Uuid),
  enabled: Schema.optionalKey(Schema.Boolean),
});
export type MailAccountPatchRequest = typeof MailAccountPatchRequest.Type;

/** 200 do `POST /mail-accounts/:id/check`. `errorCode` só em falha. */
export const MailAccountCheckResult = Schema.Struct({
  state: MailAccountState,
  checkedAt: Schema.String,
  errorCode: Schema.optionalKey(MailCheckErrorCode),
  version: Schema.Int,
});
export type MailAccountCheckResult = typeof MailAccountCheckResult.Type;

/**
 * Acesso de um bot do projeto à conta (`GET /mail-accounts/:id/bots`). Sem linha gravada, tudo `false`, sem
 * destinatários e `version: 0`.
 */
export const MailBotAccess = Schema.Struct({
  botId: Schema.String,
  canRead: Schema.Boolean,
  canSend: Schema.Boolean,
  recipients: Schema.Array(Schema.String),
  version: Schema.Int,
});
export type MailBotAccess = typeof MailBotAccess.Type;

export const MailBotAccessList = Schema.Struct({ items: Schema.Array(MailBotAccess) });
export type MailBotAccessList = typeof MailBotAccessList.Type;

/** `PUT /mail-accounts/:id/bots/:botId`. `version: 0` cria; cada `PUT` aceito soma 1. Troca a lista inteira. */
export const MailBotAccessPut = Schema.Struct({
  version: AccessVersion,
  canRead: Schema.Boolean,
  canSend: Schema.Boolean,
  recipients: Schema.Array(Schema.String.check(Schema.isMaxLength(MAIL_ADDRESS_MAX))).check(
    Schema.isMaxLength(MAIL_RECIPIENTS_MAX),
  ),
});
export type MailBotAccessPut = typeof MailBotAccessPut.Type;

/** `data` do evento `mail-account.changed` (conta criada, editada, testada, removida ou acesso dos bots mudou). */
export const MailAccountChanged = Schema.Struct({
  accountId: Schema.String,
  projectId: Schema.String,
  state: MailAccountState,
});
export type MailAccountChanged = typeof MailAccountChanged.Type;

/** Normaliza um destinatário permitido (minúsculas, sem espaços nas pontas) ou `null` se não casa com o padrão. */
export function normalizeMailRecipient(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  return value.length <= MAIL_ADDRESS_MAX && MAIL_RECIPIENT_PATTERN.test(value) ? value : null;
}

const strict = { onExcessProperty: "error" } as const;
export const decodeMailAccount = Schema.decodeUnknownSync(MailAccount);
export const decodeMailAccountList = Schema.decodeUnknownSync(MailAccountList);
export const decodeMailAccountCheckResult = Schema.decodeUnknownSync(MailAccountCheckResult);
export const decodeMailBotAccess = Schema.decodeUnknownSync(MailBotAccess);
export const decodeMailBotAccessList = Schema.decodeUnknownSync(MailBotAccessList);
export const decodeMailAccountCreateRequest = Schema.decodeUnknownSync(MailAccountCreateRequest, strict);
export const decodeMailAccountPatchRequest = Schema.decodeUnknownSync(MailAccountPatchRequest, strict);
export const decodeMailBotAccessPut = Schema.decodeUnknownSync(MailBotAccessPut, strict);
