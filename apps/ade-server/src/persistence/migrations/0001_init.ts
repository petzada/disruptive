/**
 * Initial schema: the append-only event log, the outbox and the M1 projections.
 *
 * Projections follow `docs/contracts/ade-rpc.md` §Modelo. Nested values (workspace, parts, pr,
 * issue, contextUsage) are JSON text. Timestamps are ISO 8601 UTC strings, so they sort as text.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Event log, source of `events.subscribe`. Insert only: the triggers below reject UPDATE and DELETE.
  yield* sql`
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY,
      at TEXT NOT NULL,
      type TEXT NOT NULL,
      aggregate_id TEXT,
      payload TEXT NOT NULL CHECK (json_valid(payload))
    )
  `;
  yield* sql`CREATE INDEX events_aggregate_seq ON events (aggregate_id, seq)`;
  yield* sql`
    CREATE TRIGGER events_no_update BEFORE UPDATE ON events
    BEGIN
      SELECT RAISE(ABORT, 'events is append-only');
    END
  `;
  yield* sql`
    CREATE TRIGGER events_no_delete BEFORE DELETE ON events
    BEGIN
      SELECT RAISE(ABORT, 'events is append-only');
    END
  `;

  // Side effects with retries (worktree cleanup, PR polling). `next_at` is when the item is due;
  // a claim pushes it forward by a lease, so an item claimed by a process that died runs again.
  yield* sql`
    CREATE TABLE outbox (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL CHECK (json_valid(payload)),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at TEXT NOT NULL,
      done_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX outbox_due ON outbox (next_at) WHERE done_at IS NULL`;

  yield* sql`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      default_branch TEXT,
      remote_url TEXT,
      pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
      collapsed INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
      permission_mode_default TEXT NOT NULL DEFAULT 'auto'
        CHECK (permission_mode_default IN ('auto', 'bypass')),
      last_activity_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle'
        CHECK (status IN ('idle', 'running', 'waiting', 'error', 'archived')),
      workspace TEXT NOT NULL CHECK (json_valid(workspace)),
      provider TEXT NOT NULL DEFAULT 'claude' CHECK (provider IN ('claude')),
      model TEXT NOT NULL,
      effort TEXT,
      permission_mode TEXT NOT NULL DEFAULT 'auto' CHECK (permission_mode IN ('auto', 'bypass')),
      provider_session_id TEXT,
      context_usage TEXT CHECK (context_usage IS NULL OR json_valid(context_usage)),
      pr TEXT CHECK (pr IS NULL OR json_valid(pr)),
      issue TEXT CHECK (issue IS NULL OR json_valid(issue)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT
    )
  `;
  yield* sql`CREATE INDEX threads_project_updated ON threads (project_id, updated_at)`;

  yield* sql`
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      parts TEXT NOT NULL CHECK (json_valid(parts)),
      created_at TEXT NOT NULL,
      turn_id TEXT
    )
  `;
  yield* sql`CREATE INDEX messages_thread_created ON messages (thread_id, created_at)`;

  yield* sql`
    CREATE TABLE queued_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
      parts TEXT NOT NULL CHECK (json_valid(parts)),
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX queued_messages_thread_created ON queued_messages (thread_id, created_at)`;

  yield* sql`
    CREATE TABLE approvals (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('tool', 'command', 'file-write', 'other')),
      summary TEXT NOT NULL,
      detail TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
      decided_at TEXT
    )
  `;
  yield* sql`CREATE INDEX approvals_thread_status ON approvals (thread_id, status)`;

  yield* sql`
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL CHECK (json_valid(value)),
      updated_at TEXT NOT NULL
    )
  `;
});
