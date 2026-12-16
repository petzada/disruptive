-- M3-03. Cartões passivos, sem comandos para o desktop.
CREATE TABLE ade_suggestion (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid,
  run_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('pr', 'branch', 'task')),
  repo text NOT NULL,
  pr_number integer CHECK (pr_number > 0),
  branch text,
  base_branch text,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 2000),
  url text,
  opened_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'task' OR branch IS NOT NULL),
  CHECK ((kind = 'pr') = (pr_number IS NOT NULL)),
  FOREIGN KEY (workspace_id, bot_id, project_id) REFERENCES bot_project (workspace_id, bot_id, project_id),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversation (workspace_id, id) ON DELETE CASCADE,
  UNIQUE (workspace_id, id)
);

CREATE INDEX ade_suggestion_conversation_idx ON ade_suggestion (workspace_id, conversation_id, created_at, id);
