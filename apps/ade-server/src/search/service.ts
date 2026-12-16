/**
 * `search.query` (spec M3-08 §3.8.1, docs/contracts/ade-rpc.md §search): the local half of the ⌘K
 * palette.
 *
 * Projects, threads and messages come from the SQLite projections with parameterized `LIKE` (the term
 * is escaped, so `%` and `_` are literal). Only text parts of user and assistant messages are searched
 * (never tool calls, thinking or approvals). Files come from `workspace.searchFiles` of the active
 * project, and only paths relative to its folder go out: anything absolute or with `..` is dropped.
 */
import {
  ADE_SEARCH_LIMIT_DEFAULT,
  ADE_SEARCH_LIMIT_MAX,
  ADE_SEARCH_PER_KIND_MAX,
  ADE_SEARCH_QUERY_MAX_LENGTH,
  type AdeSearchHit,
  type AdeSearchKind,
  type AdeSearchResult,
  adeSearchKinds,
} from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { WorkspaceSearch } from "../workspace/WorkspaceSearch.ts";

export interface SearchInput {
  readonly query: string;
  readonly kinds?: ReadonlyArray<AdeSearchKind>;
  readonly activeProjectId?: string;
  readonly limit?: number;
}

export interface SearchShape {
  readonly query: (input: SearchInput) => Effect.Effect<AdeSearchResult>;
}

export class SearchService extends Context.Service<SearchService, SearchShape>()("disruptive/ade/Search") {}

const SNIPPET_BEFORE = 40;
const SNIPPET_LENGTH = 160;

/** `LIKE` pattern that matches the text literally (`!` is the escape character). */
export const likePattern = (query: string): string => `%${query.replace(/[!%_]/g, (c) => `!${c}`)}%`;

/** `limit` between 1 and 50; anything else (or nothing) is 20. */
export const clampSearchLimit = (limit: number | undefined): number =>
  limit === undefined || !Number.isFinite(limit)
    ? ADE_SEARCH_LIMIT_DEFAULT
    : Math.min(ADE_SEARCH_LIMIT_MAX, Math.max(1, Math.floor(limit)));

/** The trimmed term, cut at 120 characters. */
export const normalizeQuery = (query: string): string =>
  [...query.trim()].slice(0, ADE_SEARCH_QUERY_MAX_LENGTH).join("").trim();

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Plain text around the first occurrence of `query`, at most 160 characters plus the cut marks. */
export const snippetOf = (text: string, query: string): string => {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = start + SNIPPET_LENGTH;
  const body = oneLine(text.slice(start, end));
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
};

/** A path relative to the project folder, with `/` separators and nothing that climbs out of it. */
export const isSafeRelativePath = (path: string): boolean =>
  path !== "" &&
  !path.includes("\0") &&
  !path.includes("\\") &&
  !path.startsWith("/") &&
  !/^[A-Za-z]:/.test(path) &&
  path.split("/").every((segment) => segment !== ".." && segment !== "." && segment !== "");

/**
 * Splits the total limit among the kinds in rounds (the 1st of each, then the 2nd...), at most 10 per
 * kind, and returns the items grouped in the order of `adeSearchKinds`.
 */
export const balance = (
  groups: ReadonlyMap<AdeSearchKind, ReadonlyArray<AdeSearchHit>>,
  limit: number,
): Array<AdeSearchHit> => {
  const taken = new Map<AdeSearchKind, number>();
  let total = 0;
  for (let rank = 0; rank < ADE_SEARCH_PER_KIND_MAX && total < limit; rank++) {
    for (const kind of adeSearchKinds) {
      if (total >= limit) break;
      if ((groups.get(kind)?.length ?? 0) > rank) {
        taken.set(kind, rank + 1);
        total++;
      }
    }
  }
  return adeSearchKinds.flatMap((kind) => (groups.get(kind) ?? []).slice(0, taken.get(kind) ?? 0));
};

interface ProjectRow {
  readonly id: string;
  readonly name: string;
  readonly last_activity_at: string;
}
interface ThreadRow {
  readonly id: string;
  readonly title: string;
  readonly project_id: string;
  readonly project_name: string;
  readonly updated_at: string;
}
interface MessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly thread_title: string;
  readonly project_id: string;
  readonly project_name: string;
  readonly created_at: string;
  readonly text: string;
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const workspace = yield* WorkspaceSearch;

  const projects = (pattern: string, limit: number) =>
    sql<ProjectRow>`
      SELECT id, name, last_activity_at FROM projects
      WHERE name LIKE ${pattern} ESCAPE '!'
      ORDER BY last_activity_at DESC, id DESC
      LIMIT ${limit}
    `.pipe(
      Effect.map((rows) =>
        rows.map(
          (row): AdeSearchHit => ({
            kind: "projects",
            id: row.id,
            title: row.name,
            projectId: row.id,
            updatedAt: row.last_activity_at,
          }),
        ),
      ),
    );

  const threads = (pattern: string, limit: number) =>
    sql<ThreadRow>`
      SELECT t.id, t.title, t.project_id, p.name AS project_name, t.updated_at
      FROM threads t JOIN projects p ON p.id = t.project_id
      WHERE t.title LIKE ${pattern} ESCAPE '!'
      ORDER BY t.updated_at DESC, t.id DESC
      LIMIT ${limit}
    `.pipe(
      Effect.map((rows) =>
        rows.map(
          (row): AdeSearchHit => ({
            kind: "threads",
            id: row.id,
            title: row.title,
            subtitle: row.project_name,
            projectId: row.project_id,
            threadId: row.id,
            updatedAt: row.updated_at,
          }),
        ),
      ),
    );

  // The first matching text part of each user or assistant message.
  const messages = (query: string, pattern: string, limit: number) =>
    sql<MessageRow>`
      WITH hits AS (
        SELECT m.id, m.thread_id, m.created_at,
          (SELECT json_extract(part.value, '$.text') FROM json_each(m.parts) AS part
            WHERE json_extract(part.value, '$.type') = 'text'
              AND json_extract(part.value, '$.text') LIKE ${pattern} ESCAPE '!'
            LIMIT 1) AS text
        FROM messages m
        WHERE m.role IN ('user', 'assistant')
      )
      SELECT h.id, h.thread_id, t.title AS thread_title, t.project_id, p.name AS project_name, h.created_at, h.text
      FROM hits h
      JOIN threads t ON t.id = h.thread_id
      JOIN projects p ON p.id = t.project_id
      WHERE h.text IS NOT NULL
      ORDER BY h.created_at DESC, h.id DESC
      LIMIT ${limit}
    `.pipe(
      Effect.map((rows) =>
        rows.map(
          (row): AdeSearchHit => ({
            kind: "messages",
            id: row.id,
            title: row.thread_title,
            subtitle: row.project_name,
            snippet: snippetOf(row.text, query),
            projectId: row.project_id,
            threadId: row.thread_id,
            updatedAt: row.created_at,
          }),
        ),
      ),
    );

  const files = (query: string, projectId: string | undefined, limit: number) =>
    projectId === undefined
      ? Effect.succeed([] as Array<AdeSearchHit>)
      : workspace.search({ projectId, query, limit }).pipe(
          Effect.map((entries) =>
            entries
              .filter((entry) => entry.kind === "file" && isSafeRelativePath(entry.path))
              .map((entry): AdeSearchHit => {
                const slash = entry.path.lastIndexOf("/");
                return {
                  kind: "files",
                  id: entry.path,
                  title: entry.path.slice(slash + 1),
                  ...(slash > 0 ? { subtitle: entry.path.slice(0, slash) } : {}),
                  path: entry.path,
                  projectId,
                };
              }),
          ),
          // An unknown project (or a folder that went away) has no files to show.
          Effect.catch(() => Effect.succeed([] as Array<AdeSearchHit>)),
        );

  const query: SearchShape["query"] = (input) =>
    Effect.gen(function* () {
      const term = normalizeQuery(input.query);
      if (term === "") return { items: [] };
      const limit = clampSearchLimit(input.limit);
      const perKind = Math.min(ADE_SEARCH_PER_KIND_MAX, limit);
      const kinds = new Set(input.kinds ?? adeSearchKinds);
      const pattern = likePattern(term);
      const empty = Effect.succeed([] as ReadonlyArray<AdeSearchHit>);
      const [p, t, m, f] = yield* Effect.all(
        [
          kinds.has("projects") ? projects(pattern, perKind) : empty,
          kinds.has("threads") ? threads(pattern, perKind) : empty,
          kinds.has("messages") ? messages(term, pattern, perKind) : empty,
          kinds.has("files") ? files(term, input.activeProjectId, perKind) : empty,
        ],
        { concurrency: 1 },
      ).pipe(Effect.orDie);
      const groups = new Map<AdeSearchKind, ReadonlyArray<AdeSearchHit>>([
        ["projects", p],
        ["threads", t],
        ["messages", m],
        ["files", f.slice(0, perKind)],
      ]);
      return { items: balance(groups, limit) };
    });

  return SearchService.of({ query });
});

export const layer: Layer.Layer<SearchService, never, SqlClient.SqlClient | WorkspaceSearch> = Layer.effect(
  SearchService,
  make,
);
