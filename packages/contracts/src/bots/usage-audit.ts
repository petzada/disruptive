import * as Schema from "effect/Schema";

const NonNegativeInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));

export const UsageCurrency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/));
export type UsageCurrency = typeof UsageCurrency.Type;

/** Valor decimal positivo ou zero em string (nunca número de ponto flutuante). */
export const UsageAmount = Schema.String.check(Schema.isPattern(/^\d+(?:\.\d{1,6})?$/));
export type UsageAmount = typeof UsageAmount.Type;

export const UsageCurrencyTotal = Schema.Struct({
  currency: UsageCurrency,
  amount: UsageAmount,
});
export type UsageCurrencyTotal = typeof UsageCurrencyTotal.Type;

export const UsageItem = Schema.Struct({
  botId: Schema.String,
  model: Schema.String,
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  amount: Schema.NullOr(UsageAmount),
  currency: Schema.NullOr(UsageCurrency),
});
export type UsageItem = typeof UsageItem.Type;

export const UsageBotTotal = Schema.Struct({
  botId: Schema.String,
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  costs: Schema.Array(UsageCurrencyTotal),
  hasUnknownCost: Schema.Boolean,
});
export type UsageBotTotal = typeof UsageBotTotal.Type;

export const UsageTotals = Schema.Struct({
  byBot: Schema.Array(UsageBotTotal),
  byCurrency: Schema.Array(UsageCurrencyTotal),
  hasUnknownCost: Schema.Boolean,
});
export type UsageTotals = typeof UsageTotals.Type;

export const UsageList = Schema.Struct({
  items: Schema.Array(UsageItem),
  totals: UsageTotals,
  nextCursor: Schema.NullOr(Schema.String),
});
export type UsageList = typeof UsageList.Type;

export const AuditActorType = Schema.Literals(["owner", "device", "bot", "system"]);
export type AuditActorType = typeof AuditActorType.Type;

export const AuditResult = Schema.Literals(["allowed", "denied", "succeeded", "failed", "blocked"]);
export type AuditResult = typeof AuditResult.Type;

export const AuditChainBreakReason = Schema.Literals(["missing_seq", "previous_hash", "hash"]);
export type AuditChainBreakReason = typeof AuditChainBreakReason.Type;

export const AuditItem = Schema.Struct({
  id: Schema.String,
  seq: PositiveInt,
  actorType: AuditActorType,
  actorId: Schema.String,
  botId: Schema.optionalKey(Schema.String),
  action: Schema.String,
  target: Schema.String,
  purpose: Schema.String,
  result: AuditResult,
  createdAt: Schema.String,
  previousHash: Schema.String,
  hash: Schema.String,
});
export type AuditItem = typeof AuditItem.Type;

export const AuditList = Schema.Struct({
  items: Schema.Array(AuditItem),
  nextCursor: Schema.NullOr(Schema.String),
});
export type AuditList = typeof AuditList.Type;

export const AuditIntegrity = Schema.Struct({
  ok: Schema.Boolean,
  checked: NonNegativeInt,
  verifiedThrough: NonNegativeInt,
  headSeq: NonNegativeInt,
  firstInvalidSeq: Schema.optionalKey(PositiveInt),
  reason: Schema.optionalKey(AuditChainBreakReason),
});
export type AuditIntegrity = typeof AuditIntegrity.Type;

export const decodeUsageList = Schema.decodeUnknownSync(UsageList);
export const decodeAuditList = Schema.decodeUnknownSync(AuditList);
export const decodeAuditIntegrity = Schema.decodeUnknownSync(AuditIntegrity);
