import {
  type DiffFile,
  GitHubError,
  type PrCheck,
  type PrDetail,
  type PrReviewComment,
  type PrReviewCommentThread,
} from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import { rateLimitedOf } from "../git/pullRequests.ts";
import { type GitHubClient, type GitHubRequest, nextLink, redactToken } from "../github/client.ts";
import { toCheckRuns, toPullSnapshot, toReviewComments, toReviews, toStatusChecks } from "./prGitHub.ts";

export const invalid = (message: string, status = 422) => Effect.fail(new GitHubError({ message, status }));
const malformed = () => invalid("Invalid GitHub response", 502);
export const validBranch = (s: string) =>
  !!s &&
  s !== "@" &&
  !s.startsWith("-") &&
  !s.startsWith("/") &&
  !s.endsWith("/") &&
  !s.endsWith(".") &&
  !s.includes("..") &&
  !s.includes("@{") &&
  !s.includes("//") &&
  !/[\s~^:?*[\]\\\p{Cc}]/u.test(s) &&
  s.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
export const validSha = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const obj = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
const str = (value: unknown) => (typeof value === "string" ? value : "");
const safeUrl = (url: string) => url.startsWith("https://github.com/") && !/[\s\\]/.test(url);
function link<T extends { readonly url?: string }>(item: T) {
  const { url, ...rest } = item;
  return { ...rest, ...(url && safeUrl(url) ? { url } : {}) };
}

function fileOf(raw: unknown): DiffFile | null {
  const f = obj(raw);
  const path = str(f.filename);
  if (!path || typeof f.additions !== "number" || typeof f.deletions !== "number") return null;
  const status = f.status === "added" ? "A" : f.status === "removed" ? "D" : f.status === "renamed" ? "R" : "M";
  const from = str(f.previous_filename) || path;
  const patch = str(f.patch);
  const binary = !patch && f.additions === 0 && f.deletions === 0 && status !== "R";
  const oldPath = `a/${from}`,
    newPath = `b/${path}`;
  const header = `diff --git ${oldPath} ${newPath}\n--- ${status === "A" ? "/dev/null" : oldPath}\n+++ ${status === "D" ? "/dev/null" : newPath}\n`;
  return {
    path,
    status,
    additions: f.additions,
    deletions: f.deletions,
    binary,
    ...(status === "R" ? { from } : {}),
    ...(patch ? { patch: header + patch } : !binary && f.additions + f.deletions > 0 ? { truncated: true } : {}),
  };
}

function conversations(raw: readonly unknown[]): PrReviewCommentThread[] {
  const roots = new Map<number, { root: PrReviewComment; side: "LEFT" | "RIGHT"; comments: PrReviewComment[] }>();
  for (const value of raw) {
    const item = obj(value);
    const [comment] = toReviewComments([value]);
    if (!comment) continue;
    const id = typeof item.in_reply_to_id === "number" ? item.in_reply_to_id : comment.id;
    const group = roots.get(id) ?? { root: comment, side: item.side === "LEFT" ? "LEFT" : "RIGHT", comments: [] };
    if (id === comment.id) {
      group.root = comment;
      group.side = item.side === "LEFT" ? "LEFT" : "RIGHT";
    }
    group.comments.push(link({ ...comment, body: str(item.body) }));
    roots.set(id, group);
  }
  return Array.from(roots, ([id, { root, side, comments }]) => ({
    id,
    path: root.path,
    ...(root.line ? { line: root.line } : {}),
    side,
    comments: comments.sort((a, b) => a.id - b.id),
  }));
}

export function reviewApi(client: GitHubClient, token: string, repo: string, number: number) {
  const base = `/repos/${repo}`;
  const path = `${base}/pulls/${number}`;
  // Sanitize successful external text as well as API failures before projecting it into RPCs.
  const clean = (value: unknown): unknown =>
    JSON.parse(JSON.stringify(value ?? null), (_, v: unknown) => (typeof v === "string" ? redactToken(v, token) : v));
  const failure = (e: GitHubError) =>
    rateLimitedOf(new GitHubError({ status: e.status, message: redactToken(e.message, token) }));
  const request = (input: GitHubRequest) =>
    client.request(token, input).pipe(
      Effect.mapError(failure),
      Effect.map((r) => ({ ...r, body: clean(r.body) })),
    );
  const list = (name: string) =>
    Effect.gen(function* () {
      const result = yield* client.paginate(token, `${path}/${name}?per_page=100`).pipe(Effect.mapError(failure));
      if (!result) return yield* malformed();
      return result.map(clean);
    });
  const detail = Effect.gen(function* () {
    const raw = obj((yield* request({ path })).body);
    const pull = toPullSnapshot(raw);
    const branch = str(obj(raw.head).ref),
      baseBranch = str(obj(raw.base).ref);
    if (
      !pull ||
      pull.number !== number ||
      pull.url.toLowerCase() !== `https://github.com/${repo}/pull/${number}` ||
      !validSha(pull.headSha) ||
      !validBranch(branch) ||
      !validBranch(baseBranch) ||
      (raw.state !== "open" && raw.state !== "closed")
    )
      return yield* malformed();
    return {
      ...pull,
      title: str(raw.title),
      body: str(raw.body),
      author: str(obj(raw.user).login),
      branch,
      baseBranch,
    } satisfies PrDetail;
  });
  const checks = (sha: string) =>
    Effect.gen(function* () {
      const result: PrCheck[] = [];
      for (const [endpoint, key, parse] of [
        ["check-runs", "check_runs", toCheckRuns],
        ["status", "statuses", toStatusChecks],
      ] as const) {
        let url: string | null = `${base}/commits/${sha}/${endpoint}?per_page=100`;
        const items: unknown[] = [];
        for (let i = 0; url && i < 50; i++) {
          const response = yield* request({ path: url });
          const values = obj(response.body)[key];
          if (!Array.isArray(values)) return yield* malformed();
          items.push(...values);
          url = nextLink(response.headers.get("link"));
        }
        if (url) return yield* malformed();
        for (const { name, status, kind, url } of parse({ [key]: items }))
          result.push({ name, status, kind, ...(url && safeUrl(url) ? { url } : {}) });
      }
      return result;
    });
  const get = Effect.gen(function* () {
    const pr = yield* detail;
    const [changed, reviews, comments, ci] = yield* Effect.all(
      [list("files"), list("reviews"), list("comments"), checks(pr.headSha)],
      { concurrency: 4 },
    );
    const files: DiffFile[] = [];
    for (const value of changed) {
      const file = fileOf(value);
      if (!file) return yield* malformed();
      files.push(file);
    }
    if ((yield* detail).headSha !== pr.headSha) return yield* invalid("PR head changed", 409);
    // The watcher clips text for notifications. The review screen needs the entire discussion.
    const fullReviews = reviews.flatMap((value) =>
      toReviews([value]).map((review) => link({ ...review, body: str(obj(value).body) })),
    );
    return { pr, files, reviews: fullReviews, threads: conversations(comments), checks: ci };
  });
  const write = (method: "PUT" | "POST", body: unknown) =>
    request({ path: `${path}/${method === "PUT" ? "merge" : "reviews"}`, method, body, retry: false }).pipe(
      Effect.map((r) => obj(r.body)),
    );
  return { detail, checks, get, write };
}
