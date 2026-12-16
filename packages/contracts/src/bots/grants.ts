/**
 * Concessões de ferramentas por bot e projeto (spec M4-01; docs/contracts/bots-rpc.md §M4 · Base de ferramentas).
 *
 * Cada regra segue o formato de `apps/bots-server/src/tools/scopes.ts`: `<escopo>`, `tool:<nome>`, `deny:<nome>`,
 * `deny_scope:<escopo>`, `deny_class:<classe>` ou `*`. O `PUT` substitui o conjunto inteiro e leva a `version` lida
 * (409 se divergir). Sem conjunto, nada é concedido além das permissões de git do bot.
 */
import * as Schema from "effect/Schema";

/** Mesmo padrão do `CHECK` de `bot_tool_grant.rule` (migração 0018). */
export const GRANT_RULE_PATTERN =
  /^(\*|(tool|deny):[a-z][a-z0-9_.-]{0,63}|deny_scope:[a-z][a-z0-9_.:-]{0,79}|deny_class:(read|scoped_write|spend|external_send|sensitive|merge|deploy|internet)|[a-z][a-z0-9_-]{0,31}:[a-z0-9_.-]{1,48})$/;

/** Regras por conjunto (bot, projeto). */
export const MAX_GRANT_RULES = 256;

export const GrantRule = Schema.String.check(Schema.isPattern(GRANT_RULE_PATTERN));
export type GrantRule = typeof GrantRule.Type;

export const BotToolGrants = Schema.Struct({
  rules: Schema.Array(GrantRule),
  /** Versão do conjunto. Sem conjunto gravado, `0`: o primeiro `PUT` usa `version: 0`. */
  version: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2147483647 })),
  updatedAt: Schema.NullOr(Schema.String),
});
export type BotToolGrants = typeof BotToolGrants.Type;

export const BotToolGrantsPut = Schema.Struct({
  version: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2147483647 })),
  rules: Schema.Array(GrantRule).check(
    Schema.makeFilter((rules) => rules.length <= MAX_GRANT_RULES && new Set(rules).size === rules.length),
  ),
});
export type BotToolGrantsPut = typeof BotToolGrantsPut.Type;

const strict = { onExcessProperty: "error" } as const;
export const decodeBotToolGrants = Schema.decodeUnknownSync(BotToolGrants);
export const decodeBotToolGrantsPut = Schema.decodeUnknownSync(BotToolGrantsPut, strict);
