CREATE EXTENSION IF NOT EXISTS vector;

-- Projeto nulo identifica uma técnica global. A FK de bot também vale nesse caso.
CREATE TABLE bot_memory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid,
  content text NOT NULL CHECK (char_length(btrim(content)) BETWEEN 1 AND 8000),
  external boolean NOT NULL,
  document tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED NOT NULL,
  embedding vector(1024),
  pending boolean GENERATED ALWAYS AS (embedding IS NULL) STORED NOT NULL,
  CONSTRAINT memory_bot_fkey FOREIGN KEY (workspace_id, bot_id)
    REFERENCES bot (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT memory_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE
);

CREATE INDEX memory_scope_idx ON bot_memory (workspace_id, bot_id, project_id);
CREATE INDEX memory_document_idx ON bot_memory USING gin (document);
