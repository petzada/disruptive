-- 0012: passar caso ADE -> bot (spec M3-02, issue #238).
-- Aditiva e compatível com rollback: a imagem anterior ignora as novas tabelas.
-- Toda tabela carrega workspace_id e usa chaves estrangeiras compostas para impedir vazamento entre workspaces.

CREATE TABLE case_handoff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid NOT NULL,
  source_thread_id text NOT NULL CONSTRAINT case_handoff_source_thread_id_check CHECK (
    (char_length(btrim(source_thread_id)) BETWEEN 1 AND 200) IS TRUE
  ),
  repo text CONSTRAINT case_handoff_repo_check CHECK (
    repo IS NULL
    OR (
      repo ~ '^[a-z0-9_.-]+/[a-z0-9_.-]+$'
      AND repo !~ '([.][.]|^[.]/|/[.]$|[.]git$)'
    ) IS TRUE
  ),
  branch text CONSTRAINT case_handoff_branch_check CHECK (
    branch IS NULL
    OR (
      char_length(btrim(branch)) BETWEEN 1 AND 200
      AND branch !~ '^-'
      AND branch !~ '\.\.'
      AND branch !~ '[[:cntrl:][:space:]]'
    ) IS TRUE
  ),
  commit_sha text CONSTRAINT case_handoff_commit_sha_check CHECK (
    commit_sha IS NULL OR (commit_sha ~ '^[0-9a-f]{40}$') IS TRUE
  ),
  summary jsonb NOT NULL CONSTRAINT case_handoff_summary_check CHECK (
    (
      jsonb_typeof(summary) = 'object'
      AND jsonb_typeof(summary -> 'objective') = 'string'
      AND char_length(btrim(summary ->> 'objective')) BETWEEN 1 AND 4000
      AND jsonb_typeof(summary -> 'done') = 'string'
      AND char_length(summary ->> 'done') <= 8000
      AND jsonb_typeof(summary -> 'remaining') = 'string'
      AND char_length(summary ->> 'remaining') <= 8000
      AND (
        NOT (summary ? 'notes')
        OR (jsonb_typeof(summary -> 'notes') = 'string' AND char_length(summary ->> 'notes') <= 8000)
      )
    ) IS TRUE
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT case_handoff_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT case_handoff_workspace_message_key UNIQUE (workspace_id, conversation_id, message_id),
  CONSTRAINT case_handoff_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id),
  CONSTRAINT case_handoff_conversation_fkey FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES conversation (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT case_handoff_message_fkey FOREIGN KEY (workspace_id, conversation_id, message_id)
    REFERENCES message (workspace_id, conversation_id, id) ON DELETE CASCADE
);

CREATE INDEX case_handoff_conversation_idx
  ON case_handoff (workspace_id, conversation_id, created_at DESC, id DESC);

CREATE TABLE case_handoff_file (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  handoff_id uuid NOT NULL,
  path text NOT NULL CONSTRAINT case_handoff_file_path_check CHECK (
    (
      char_length(path) BETWEEN 1 AND 512
      AND left(path, 1) <> '/'
      AND position('\' in path) = 0
      AND path !~ '^[A-Za-z]:'
      AND path !~ '(^|/)\.\.(/|$)'
      AND path !~ '(^|/)\.(/|$)'
    ) IS TRUE
  ),
  kind text NOT NULL CONSTRAINT case_handoff_file_kind_check CHECK (kind IN ('repo_ref', 'snippet')),
  excerpt text CONSTRAINT case_handoff_file_excerpt_check CHECK (
    (
      (kind = 'repo_ref' AND excerpt IS NULL)
      OR (kind = 'snippet' AND excerpt IS NOT NULL AND octet_length(excerpt) <= 32768)
    ) IS TRUE
  ),
  sha256 text CONSTRAINT case_handoff_file_sha256_check CHECK (
    sha256 IS NULL OR (sha256 ~ '^[0-9a-f]{64}$') IS TRUE
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT case_handoff_file_workspace_handoff_path_key UNIQUE (workspace_id, handoff_id, path),
  CONSTRAINT case_handoff_file_handoff_fkey FOREIGN KEY (workspace_id, handoff_id)
    REFERENCES case_handoff (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX case_handoff_file_handoff_idx
  ON case_handoff_file (workspace_id, handoff_id, created_at ASC, id ASC);
