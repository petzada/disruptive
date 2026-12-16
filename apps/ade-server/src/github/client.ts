/**
 * `fetch` client for the GitHub API (`api.github.com`), REST and GraphQL. No GitHub App, no other
 * forges, no telemetry.
 *
 * - Auth by header (`Authorization: Bearer`), never in the URL. The token only goes to the API
 *   origin: a `Link` page on another origin is refused.
 * - Generic `User-Agent` (`disruptive`) and `X-GitHub-Api-Version`.
 * - Pagination through `Link: rel="next"`, with a page cap against loops.
 * - Rate limit (429, or 403 naming the limit or with `x-ratelimit-remaining: 0`, or GraphQL
 *   `RATE_LIMITED`) becomes `GitHubError` with the time the limit resets, and is not retried.
 * - Retries only for 5xx and network failures/timeouts, with exponential backoff.
 * - Timeout per attempt.
 * - Errors and logs never carry the token: every message is scrubbed before it leaves.
 *
 * Rate-limit detection and error-body parsing ported from T3 Code (v0.1.15,
 * packages/source-control-github/src/server/GitHubRequestPolicy.ts and GitHubRest.ts), rewritten
 * over plain `fetch` without T3's quota reserve, credential pinning or Effect `HttpClient`.
 */
import { GitHubError } from "@disruptive/contracts";
import * as Effect from "effect/Effect";

export const GITHUB_API_URL = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const GITHUB_USER_AGENT = "disruptive";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface GitHubClientOptions {
  /** Default `https://api.github.com`. */
  readonly apiUrl?: string;
  /** Replaces the global `fetch` (tests never reach the network). */
  readonly fetch?: Fetch;
  /** Per attempt. Default 30 s. */
  readonly timeoutMs?: number;
  /** Extra attempts after a 5xx or network failure. Default 2. */
  readonly retries?: number;
  /** Backoff of retry `n` (from 1). Default 500 ms × 2^(n-1). */
  readonly backoffMs?: (attempt: number) => number;
  /** Replaces the wait between retries (tests). */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Clock, for the rate-limit reset when only `Retry-After` is given. */
  readonly now?: () => number;
}

export interface GitHubRequest {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path relative to the API root (`/user`) or an absolute URL on the API origin. */
  readonly path: string;
  /** A write with an uncertain outcome must not be repeated. */
  readonly retry?: boolean;
  readonly body?: unknown;
  /** Default `application/vnd.github+json`. */
  readonly accept?: string;
  /**
   * ETag of the last answer (`If-None-Match`). A `304 Not Modified` then succeeds with `status: 304`
   * and a `null` body (conditional requests that hit do not count against the rate limit).
   */
  readonly ifNoneMatch?: string;
}

export interface GitHubResponse {
  readonly status: number;
  readonly headers: Headers;
  /** Parsed JSON, or `null` for an empty body. */
  readonly body: unknown;
}

export interface GitHubClient {
  readonly apiUrl: string;
  /** One request. Any non-2xx is a `GitHubError` (except a 404 when `allowNotFound`). */
  readonly request: (token: string, request: GitHubRequest) => Effect.Effect<GitHubResponse, GitHubError>;
  /** Every page of a list endpoint; `null` when the first page is a 404. */
  readonly paginate: (
    token: string,
    path: string,
    options?: { readonly maxPages?: number },
  ) => Effect.Effect<ReadonlyArray<unknown> | null, GitHubError>;
  /** A GraphQL query; `data` on success, `GitHubError` for HTTP or GraphQL errors. */
  readonly graphql: (
    token: string,
    query: string,
    variables?: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, GitHubError>;
  /**
   * A text download (Actions job logs): a `GET` that may redirect to a signed URL on another origin.
   * The redirect is followed by hand, without the `Authorization` header. `null` on 404 or 410
   * (logs expired or never kept). The text is cut to the last `maxBytes` characters.
   */
  readonly download: (
    token: string,
    path: string,
    options?: { readonly maxBytes?: number },
  ) => Effect.Effect<string | null, GitHubError>;
}

/** Safety net against a `Link` loop. */
export const DEFAULT_MAX_PAGES = 50;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 2;

/** URL of `rel="next"` in a `Link` header. */
export function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (match?.[1]) return match[1];
  }
  return null;
}

/** Replaces the token wherever it shows up. */
export function redactToken(text: string, token: string): string {
  return token.length > 0 ? text.split(token).join("***") : text;
}

type HeaderBag = Pick<Headers, "get">;

/**
 * When the limit lifts, in ms since the epoch: `Retry-After` (seconds or HTTP date), else
 * `x-ratelimit-reset` (epoch seconds). From T3's `retryAtFrom`.
 */
export function rateLimitResetAt(headers: HeaderBag, now: number): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return now + seconds * 1000;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return date;
  }
  const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
  return Number.isFinite(reset) && reset > 0 ? reset : undefined;
}

const namesLimit = (text: unknown): boolean =>
  typeof text === "string" && /rate limit|abuse detection mechanism/i.test(text);

/** From T3's `isRateLimited`: 429, or a 403 that names the limit or has no quota left. */
export function isRateLimited(status: number, headers: HeaderBag, message: string | undefined): boolean {
  return status === 429 || (status === 403 && (headers.get("x-ratelimit-remaining") === "0" || namesLimit(message)));
}

/** `message` plus the `errors[]` details of a GitHub error body (T3's `restErrorMessages`). */
export function errorMessageOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as { message?: unknown; errors?: unknown };
  const messages: Array<string> = [];
  if (typeof record.message === "string") messages.push(record.message);
  if (Array.isArray(record.errors)) {
    for (const error of record.errors) {
      if (typeof error === "string") messages.push(error);
      else if (typeof error === "object" && error !== null) {
        const { message, field, code } = error as { message?: unknown; field?: unknown; code?: unknown };
        if (typeof message === "string") messages.push(message);
        else if (typeof field === "string" && typeof code === "string") messages.push(`${field} ${code}`);
      }
    }
  }
  return messages.length > 0 ? messages.join("; ") : undefined;
}

function rateLimitError(status: number, headers: HeaderBag, now: number): GitHubError {
  const resetAt = rateLimitResetAt(headers, now);
  const when = resetAt === undefined ? "" : `; resets at ${new Date(resetAt).toISOString()}`;
  return new GitHubError({ status, message: `GitHub API rate limit exceeded${when}` });
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Outcome of one attempt: an answer, or a failure that may be retried. */
type Attempt =
  | { readonly _tag: "Answer"; readonly response: Response; readonly text: string }
  | { readonly _tag: "NetworkFailure"; readonly message: string };

export function makeGitHubClient(options: GitHubClientOptions = {}): GitHubClient {
  const apiUrl = (options.apiUrl ?? GITHUB_API_URL).replace(/\/+$/, "");
  const apiOrigin = new URL(apiUrl).origin;
  const doFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = options.retries ?? DEFAULT_RETRIES;
  const backoffMs = options.backoffMs ?? ((attempt: number) => 500 * 2 ** (attempt - 1));
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  const urlOf = (path: string): string | null => {
    if (/^https?:\/\//i.test(path)) {
      try {
        return new URL(path).origin === apiOrigin ? path : null;
      } catch {
        return null;
      }
    }
    return `${apiUrl}/${path.replace(/^\/+/, "")}`;
  };

  /** Path of a URL without query, for logs (queries may carry branches or SHAs). */
  const logPath = (url: string) => {
    try {
      return new URL(url).pathname;
    } catch {
      return "?";
    }
  };

  const attempt = async (url: string, token: string, request: GitHubRequest, redirect?: "manual"): Promise<Attempt> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        Accept: request.accept ?? "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": GITHUB_USER_AGENT,
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
      };
      if (request.ifNoneMatch !== undefined) headers["If-None-Match"] = request.ifNoneMatch;
      const init: RequestInit = { method: request.method ?? "GET", headers, signal: controller.signal };
      if (redirect !== undefined) init.redirect = redirect;
      if (request.body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(request.body);
      }
      const response = await doFetch(url, init);
      const text = await response.text();
      return { _tag: "Answer", response, text };
    } catch (cause) {
      const message = controller.signal.aborted
        ? `request timed out after ${timeoutMs} ms`
        : cause instanceof Error
          ? cause.message
          : "network error";
      return { _tag: "NetworkFailure", message: redactToken(message, token) };
    } finally {
      clearTimeout(timer);
    }
  };

  /** Like `attempt`, without following redirects (the token must not travel to the redirect target). */
  const attemptManual = (url: string, token: string, request: GitHubRequest): Promise<Attempt> =>
    attempt(url, token, request, "manual");

  const parse = (text: string): unknown => {
    if (text.trim() === "") return null;
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };

  /** Sends with retries; resolves with the final answer, or fails after the last network failure. */
  const send = (token: string, request: GitHubRequest, allowNotFound: boolean) =>
    Effect.gen(function* () {
      const url = urlOf(request.path);
      if (url === null) {
        return yield* Effect.fail(new GitHubError({ status: 0, message: "refused a URL outside the GitHub API" }));
      }
      for (let n = 0; ; n++) {
        const result = yield* Effect.promise(() => attempt(url, token, request));
        const retryable =
          result._tag === "NetworkFailure" || (result.response.status >= 500 && result.response.status <= 599);
        if (request.retry !== false && retryable && n < retries) {
          const delay = backoffMs(n + 1);
          yield* Effect.logWarning("github.request.retry").pipe(
            Effect.annotateLogs({
              path: logPath(url),
              status: result._tag === "Answer" ? result.response.status : 0,
              attempt: n + 1,
              delayMs: delay,
            }),
          );
          yield* Effect.promise(() => sleep(delay));
          continue;
        }
        if (result._tag === "NetworkFailure") {
          return yield* Effect.fail(new GitHubError({ status: 0, message: result.message }));
        }
        const { response, text } = result;
        const body = parse(text);
        if (request.ifNoneMatch !== undefined && response.status === 304) {
          return { status: 304, headers: response.headers, body: null } satisfies GitHubResponse;
        }
        if (response.ok || (allowNotFound && response.status === 404)) {
          if (body === undefined) {
            return yield* Effect.fail(new GitHubError({ status: response.status, message: "invalid JSON" }));
          }
          return { status: response.status, headers: response.headers, body } satisfies GitHubResponse;
        }
        const message = errorMessageOf(body);
        if (isRateLimited(response.status, response.headers, message ?? text)) {
          return yield* Effect.fail(rateLimitError(response.status, response.headers, now()));
        }
        return yield* Effect.fail(
          new GitHubError({
            status: response.status,
            message: redactToken(message ?? (response.statusText || `HTTP ${response.status}`), token),
          }),
        );
      }
    });

  const request: GitHubClient["request"] = (token, input) =>
    send(token, input, false).pipe(Effect.withSpan("GitHubClient.request"));

  const paginate: GitHubClient["paginate"] = (token, path, paginateOptions) =>
    Effect.gen(function* () {
      const maxPages = paginateOptions?.maxPages ?? DEFAULT_MAX_PAGES;
      const items: Array<unknown> = [];
      let next: string | null = path;
      for (let page = 0; next !== null && page < maxPages; page++) {
        const response: GitHubResponse = yield* send(token, { path: next }, page === 0);
        if (response.status === 404) return null;
        if (!Array.isArray(response.body)) {
          return yield* Effect.fail(new GitHubError({ status: response.status, message: "invalid JSON" }));
        }
        items.push(...response.body);
        next = nextLink(response.headers.get("link"));
      }
      return items;
    }).pipe(Effect.withSpan("GitHubClient.paginate"));

  const graphql: GitHubClient["graphql"] = (token, query, variables) =>
    Effect.gen(function* () {
      const response = yield* send(token, { method: "POST", path: "/graphql", body: { query, variables } }, false);
      const body = response.body as { data?: unknown; errors?: unknown } | null;
      const errors = Array.isArray(body?.errors)
        ? (body.errors as ReadonlyArray<{ readonly type?: unknown; readonly message?: unknown }>)
        : [];
      if (errors.length > 0) {
        const limited =
          response.headers.get("x-ratelimit-remaining") === "0" ||
          errors.some((error) => error.type === "RATE_LIMITED" || namesLimit(error.message));
        if (limited) return yield* Effect.fail(rateLimitError(response.status, response.headers, now()));
        const message = errors
          .map((error) => (typeof error.message === "string" ? error.message : "GraphQL error"))
          .join("; ");
        return yield* Effect.fail(new GitHubError({ status: response.status, message: redactToken(message, token) }));
      }
      return body?.data ?? null;
    }).pipe(Effect.withSpan("GitHubClient.graphql"));

  /** One attempt at a URL outside the API (the signed log URL): no token, no retry. */
  const fetchPlain = async (url: string): Promise<Attempt> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await doFetch(url, {
        method: "GET",
        headers: { "User-Agent": GITHUB_USER_AGENT },
        signal: controller.signal,
      });
      return { _tag: "Answer", response, text: await response.text() };
    } catch (cause) {
      const message = controller.signal.aborted
        ? `request timed out after ${timeoutMs} ms`
        : cause instanceof Error
          ? cause.message
          : "network error";
      return { _tag: "NetworkFailure", message };
    } finally {
      clearTimeout(timer);
    }
  };

  const download: GitHubClient["download"] = (token, path, downloadOptions) =>
    Effect.gen(function* () {
      const url = urlOf(path);
      if (url === null) {
        return yield* Effect.fail(new GitHubError({ status: 0, message: "refused a URL outside the GitHub API" }));
      }
      const cut = (text: string) => {
        const max = downloadOptions?.maxBytes;
        return max !== undefined && text.length > max ? text.slice(text.length - max) : text;
      };
      const first = yield* Effect.promise(() =>
        attemptManual(url, token, { path, accept: "application/vnd.github+json" }),
      );
      if (first._tag === "NetworkFailure") {
        return yield* Effect.fail(new GitHubError({ status: 0, message: first.message }));
      }
      const { response } = first;
      if (response.status === 404 || response.status === 410) return null;
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (location === null)
          return yield* Effect.fail(
            new GitHubError({ status: response.status, message: "redirect without a location" }),
          );
        const target = yield* Effect.promise(() => fetchPlain(location));
        if (target._tag === "NetworkFailure") {
          return yield* Effect.fail(new GitHubError({ status: 0, message: redactToken(target.message, token) }));
        }
        if (target.response.status === 404 || target.response.status === 410) return null;
        if (!target.response.ok) {
          return yield* Effect.fail(
            new GitHubError({ status: target.response.status, message: `HTTP ${target.response.status}` }),
          );
        }
        return cut(target.text);
      }
      if (response.ok) return cut(first.text);
      const message = errorMessageOf(parse(first.text));
      if (isRateLimited(response.status, response.headers, message ?? first.text)) {
        return yield* Effect.fail(rateLimitError(response.status, response.headers, now()));
      }
      return yield* Effect.fail(
        new GitHubError({
          status: response.status,
          message: redactToken(message ?? (response.statusText || `HTTP ${response.status}`), token),
        }),
      );
    }).pipe(Effect.withSpan("GitHubClient.download"));

  return { apiUrl, request, paginate, graphql, download };
}
