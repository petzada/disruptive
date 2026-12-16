import type {
  AdeSuggestion,
  DiffFile,
  PrCheck,
  PrDetail,
  PrReview,
  PrReviewCommentThread,
} from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import type { BotsApi } from "../bots/api.ts";
import { browserStore, readString, STORAGE_PREFIX, writeString } from "../prefs/storage.ts";
import type { DiffComment } from "./comments.ts";

export interface Review {
  readonly pr: PrDetail;
  readonly files: readonly DiffFile[];
  readonly checks: readonly PrCheck[];
  readonly threads: readonly PrReviewCommentThread[];
  readonly reviews: readonly PrReview[];
}
export type Origin = Pick<AdeSuggestion, "botId" | "conversationId" | "prNumber" | "repo">;
const originKey = (threadId: string) => `${STORAGE_PREFIX}review.origin.${threadId}`;
export function rememberOrigin(threadId: string, card: AdeSuggestion) {
  const { botId, conversationId, repo, prNumber } = card;
  writeString(browserStore(), originKey(threadId), JSON.stringify({ botId, conversationId, repo, prNumber }));
}
export function readOrigin(threadId: string): Origin | undefined {
  const raw = readString(browserStore(), originKey(threadId));
  if (!raw) return;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      value &&
      typeof value === "object" &&
      "repo" in value &&
      typeof value.repo === "string" &&
      "botId" in value &&
      typeof value.botId === "string" &&
      "conversationId" in value &&
      typeof value.conversationId === "string" &&
      "prNumber" in value &&
      typeof value.prNumber === "number"
    ) {
      return { repo: value.repo, botId: value.botId, conversationId: value.conversationId, prNumber: value.prNumber };
    }
    return undefined;
  } catch {
    return undefined;
  }
}
export function githubLink(card: AdeSuggestion) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(card.repo) || card.repo.split("/").some((part) => part === "." || part === ".."))
    return;
  const base = `https://github.com/${card.repo}`;
  return card.kind === "pr" && card.prNumber ? `${base}/pull/${card.prNumber}` : base;
}
export async function openSuggestion(client: Pick<AdeClient, "run">, card: AdeSuggestion) {
  if (!card.prNumber || card.kind !== "pr" || !githubLink(card)) throw new Error("pr");
  const { repo, prNumber, branch, botId, id } = card;
  try {
    const { thread } = await client.run((rpc) =>
      rpc["pr.openForReview"]({ repo, prNumber, botId, suggestionId: id, ...(branch ? { branch } : {}) }),
    );
    return thread.id;
  } catch (error) {
    if (typeof error === "object" && error !== null && "_tag" in error && error._tag === "RepoNotCloned") return;
    throw error;
  }
}
export function canMerge(review: Review, allowed: boolean) {
  const p = review.pr;
  return (
    allowed &&
    p.state === "open" &&
    !p.draft &&
    p.mergeable === true &&
    (p.mergeableState === undefined || p.mergeableState === "clean" || p.mergeableState === "has_hooks") &&
    review.checks.every((check) => check.status === "passed")
  );
}
export async function policy(origin: Origin | undefined, api?: Pick<BotsApi, "permissions">) {
  if (!origin) return true;
  try {
    return (await api?.permissions(origin.botId))?.allowMerge === true;
  } catch {
    return false;
  }
}
export type Method = "squash" | "merge" | "rebase";
export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
export function submitReview(
  client: Pick<AdeClient, "run">,
  threadId: string,
  event: ReviewEvent,
  body: string,
  drafts: readonly DiffComment[],
) {
  const comments = drafts.map((c) => ({
    path: c.path,
    line: c.end,
    side: c.side === "old" ? ("LEFT" as const) : ("RIGHT" as const),
    body: c.text,
  }));
  return client.run((rpc) => rpc["pr.submitReview"]({ threadId, event, ...(body ? { body } : {}), comments }));
}
export function feedback(body: string, drafts: readonly DiffComment[], label: string) {
  const nonce = crypto.randomUUID();
  const data = [body, ...drafts.map((c) => `${c.path}:${c.end} ${c.text}`)].join("\n");
  return `${label}\n<<<${nonce}>>>\n${data}\n<<</${nonce}>>>`;
}
