/**
 * `search` group (spec M3-08 §3.8.1, docs/contracts/ade-rpc.md §search): the local half of the ⌘K
 * palette. Text search over projects, threads and messages of the ADE database and, for `files`, the
 * `workspace.searchFiles` index of the active project. Snippets are plain text: the UI highlights the
 * term by splitting strings, never with `innerHTML`.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

export const adeSearchKinds = ["projects", "threads", "messages", "files"] as const;
export const AdeSearchKind = Schema.Literals(adeSearchKinds);
export type AdeSearchKind = typeof AdeSearchKind.Type;

/** `query` has 1 to 120 characters after trimming. */
export const ADE_SEARCH_QUERY_MAX_LENGTH = 120;
/** `limit` goes from 1 to 50 (default 20); at most 10 results per kind. */
export const ADE_SEARCH_LIMIT_DEFAULT = 20;
export const ADE_SEARCH_LIMIT_MAX = 50;
export const ADE_SEARCH_PER_KIND_MAX = 10;

/**
 * One result. `files`: `path` is relative to the active project's folder (`/` separators), `id` is the
 * same path, `projectId` the active project. `messages`: `threadId` and `projectId` of the message.
 */
export const AdeSearchHit = Schema.Struct({
  kind: AdeSearchKind,
  id: Schema.String,
  title: Schema.String,
  subtitle: Schema.optionalKey(Schema.String),
  snippet: Schema.optionalKey(Schema.String),
  projectId: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.String),
});
export type AdeSearchHit = typeof AdeSearchHit.Type;

export const AdeSearchResult = Schema.Struct({ items: Schema.Array(AdeSearchHit) });
export type AdeSearchResult = typeof AdeSearchResult.Type;

/**
 * Searches the ADE. An empty (or blank) `query` returns no items; a `query` over 120 characters is cut.
 * Without `kinds`, every kind; `files` only with an existing `activeProjectId`. Results come grouped
 * in the order of `adeSearchKinds`.
 */
export const SearchQueryRpc = Rpc.make("search.query", {
  payload: Schema.Struct({
    query: Schema.String,
    kinds: Schema.optionalKey(Schema.Array(AdeSearchKind)),
    activeProjectId: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Number),
  }),
  success: AdeSearchResult,
});

export const SearchRpcs = RpcGroup.make(SearchQueryRpc);
