/**
 * Failure codes the API and ACP brains add to Claude Code's (`claude/stream.ts`), and which of them ask the owner to
 * act. A run's `failed {code}` carries only the code: never the provider's text.
 */

export const BRAIN_CODES = {
  /** No key for this provider (the Vault has none, or M2-08 is not there yet). */
  credentialMissing: "credential_missing",
  /** The provider refused the key (401/403). */
  credentialRejected: "credential_rejected",
  /** The endpoint kept with the key is not a plain `https` URL. */
  endpointInvalid: "endpoint_invalid",
  /** A reserve brain is configured but the owner did not authorize it: nothing switched to it. */
  reserveUnauthorized: "reserve_unauthorized",
} as const;

/**
 * Codes that end a turn with "ação necessária": the owner (not a retry) fixes them. The conversation is kept and no
 * tool ran.
 */
export const ACTION_REQUIRED_CODES: ReadonlySet<string> = new Set([
  "login_required",
  "credential_missing",
  "credential_rejected",
  "endpoint_invalid",
  "plan_limit",
  "model_unavailable",
  "reserve_unauthorized",
  "invalid_brain",
]);

/**
 * Failures a configured and authorized reserve may take over, when the primary brain produced nothing yet (no text,
 * no tool request): the turn never reached a model, so running it elsewhere has no effect twice.
 */
export const RESERVE_ELIGIBLE_CODES: ReadonlySet<string> = new Set([
  "login_required",
  "credential_missing",
  "credential_rejected",
  "plan_limit",
  "model_unavailable",
  "provider_unavailable",
  "brain_unavailable",
]);

export function isActionRequired(code: string): boolean {
  return ACTION_REQUIRED_CODES.has(code);
}

/** `provider/model`, split on the first `/` (the model may have its own, as on OpenAI-compatible routers). */
export function splitRoute(model: string): { provider: string; model: string } | undefined {
  const i = model.indexOf("/");
  if (i <= 0 || i === model.length - 1) return undefined;
  const provider = model.slice(0, i).toLowerCase();
  const rest = model.slice(i + 1);
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(provider) || !/^[A-Za-z0-9._:\-/[\]@]{1,200}$/.test(rest)) return undefined;
  return { provider, model: rest };
}
