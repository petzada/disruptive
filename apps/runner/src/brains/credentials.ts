/**
 * Where a brain's key comes from (spec M2-04 §Integrar cérebros por API e ACP; ADR 0005). The key lives in the Vault
 * (M2-08) and reaches the runner only through a `CredentialProvider`. Until the Vault exists, the provider the runner
 * starts with (`vaultPendingCredentials`) has no key for anyone: every API or ACP run fails closed with
 * `credential_missing`, and nothing falls back to a key in the environment.
 *
 * The key is held in a `Secret`, which prints as a placeholder: a log line, a JSON dump or an error built from it
 * never carries the value. Only the code that sends the request calls `reveal()`.
 */

const REDACTED = "[segredo]";

export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** The key itself, for the one header or child environment that needs it. Never log the result. */
  reveal(): string {
    return this.#value;
  }

  get empty(): boolean {
    return this.#value.trim() === "";
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return REDACTED;
  }
}

/** Who a key is for. The bot is the container's own: a runner never asks for another bot's key. */
export interface CredentialRequest {
  /** `anthropic`, `openai` (API) or the ACP agent's id (`gemini`). */
  readonly provider: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly signal: AbortSignal;
}

export interface Credential {
  readonly secret: Secret;
  /** An OpenAI-compatible or proxied endpoint kept with the key. Absent: the provider's own. */
  readonly baseUrl?: string;
}

export type CredentialResult =
  | { readonly ok: true; readonly credential: Credential }
  | { readonly ok: false; readonly code: "credential_missing" };

export interface CredentialProvider {
  get(request: CredentialRequest): Promise<CredentialResult>;
}

/** The runner's provider until the Vault (M2-08): no key, for any provider. Fails closed. */
export const vaultPendingCredentials: CredentialProvider = {
  get: () => Promise.resolve({ ok: false, code: "credential_missing" }),
};

/** Asks the provider and turns anything unexpected (a throw, an empty key) into `credential_missing`. */
export async function fetchCredential(
  provider: CredentialProvider,
  request: CredentialRequest,
): Promise<CredentialResult> {
  try {
    const result = await provider.get(request);
    if (!result.ok) return { ok: false, code: "credential_missing" };
    if (!(result.credential.secret instanceof Secret) || result.credential.secret.empty)
      return { ok: false, code: "credential_missing" };
    return result;
  } catch {
    return { ok: false, code: "credential_missing" };
  }
}
