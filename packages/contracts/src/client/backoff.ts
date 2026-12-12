/** Reconnection backoff: exponential, capped (spec 0.4.3: "até 5 s"). */
export interface BackoffOptions {
  /** First delay, in ms. Default 250. */
  readonly initialMs?: number;
  /** Ceiling, in ms. Default 5000. */
  readonly maxMs?: number;
}

export const DEFAULT_BACKOFF_INITIAL_MS = 250;
export const DEFAULT_BACKOFF_MAX_MS = 5000;

/** Delay before reconnection attempt `attempt` (0-based): `initial * 2^attempt`, at most `max`. */
export function backoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const initial = options.initialMs ?? DEFAULT_BACKOFF_INITIAL_MS;
  const max = options.maxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const exponent = Math.max(0, Math.min(attempt, 30));
  return Math.min(max, initial * 2 ** exponent);
}
