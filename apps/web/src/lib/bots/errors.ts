import type { BotsCommandError, BotsErrorCode } from "@disruptive/desktop";

const CODES: ReadonlySet<string> = new Set<BotsErrorCode>([
  "invalid_input",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "expired",
  "rate_limited",
  "unavailable",
  "invalid_origin",
  "invalid_code",
  "invalid_label",
  "already_paired",
  "not_paired",
  "network",
  "protocol",
  "vault",
]);

/** A skill package rejection code (`SkillRejectReason`): `skill.` plus lowercase and `_`. Never the rejected value. */
const SKILL_REASON = /^skill\.[a-z_]{1,42}$/;

/** Reads a rejection of a `bots_*` command. Anything outside the contract becomes `protocol`. */
export function toBotsError(cause: unknown): BotsCommandError {
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const { code, retryAfterMs, reason } = cause as { code: unknown; retryAfterMs?: unknown; reason?: unknown };
    if (typeof code === "string" && CODES.has(code)) {
      const error: BotsCommandError = { code: code as BotsErrorCode };
      if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
        error.retryAfterMs = retryAfterMs;
      }
      if (typeof reason === "string" && SKILL_REASON.test(reason)) error.reason = reason;
      return error;
    }
  }
  return { code: "protocol" };
}
