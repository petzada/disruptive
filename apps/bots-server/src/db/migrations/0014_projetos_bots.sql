-- 0014: projetos de bots, desvínculo lógico de bot_project e memória compartilhada do projeto (spec M3-04, issue #243).
-- Aditiva: colunas novas com defaults/nullable e nova tabela project_memory; compatível com rollback.

ALTER TABLE project
  ADD COLUMN description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  ADD COLUMN context text NOT NULL DEFAULT '' CHECK (char_length(context) <= 32000),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN archived_at timestamptz,
  ADD CONSTRAINT project_personal_not_archived_check CHECK (NOT (personal AND archived_at IS NOT NULL));

ALTER TABLE bot_project
  ADD COLUMN removed_at timestamptz;

CREATE INDEX bot_project_active_project_idx
  ON bot_project (workspace_id, project_id)
  WHERE removed_at IS NULL;

CREATE TABLE project_memory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  author_bot_id uuid,
  content text NOT NULL CHECK (char_length(btrim(content)) BETWEEN 1 AND 8000),
  external boolean NOT NULL DEFAULT false,
  document tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED NOT NULL,
  embedding vector(1024),
  pending boolean GENERATED ALWAYS AS (embedding IS NULL) STORED NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_memory_project_fkey FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT project_memory_author_bot_fkey FOREIGN KEY (workspace_id, author_bot_id)
    REFERENCES bot (workspace_id, id) ON DELETE SET NULL (author_bot_id)
);

CREATE INDEX project_memory_scope_idx ON project_memory (workspace_id, project_id);
CREATE INDEX project_memory_document_idx ON project_memory USING gin (document);
