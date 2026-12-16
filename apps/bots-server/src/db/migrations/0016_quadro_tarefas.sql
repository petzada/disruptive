-- M3-06. Independente da 0017, também em instalações que já a aplicaram.
CREATE TABLE board_column (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9_-]{1,40}$'),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  position integer NOT NULL CHECK (position >= 0),
  is_done boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, project_id) REFERENCES project(workspace_id, id) ON DELETE CASCADE,
  UNIQUE (workspace_id, project_id, slug),
  UNIQUE (workspace_id, project_id, id)
);

CREATE TABLE board_task (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  column_id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 16000),
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  assigned_bot_id uuid,
  conversation_id uuid,
  github_repo text,
  github_issue_number integer CHECK (github_issue_number > 0),
  github_issue_url text,
  github_pr_number integer CHECK (github_pr_number > 0),
  github_pr_url text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, project_id) REFERENCES project(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, project_id, column_id)
    REFERENCES board_column(workspace_id, project_id, id) ON DELETE RESTRICT,
  -- Remover o bot (ou o vínculo) desatribui a tarefa, sem apagar o histórico do quadro.
  FOREIGN KEY (workspace_id, assigned_bot_id, project_id)
    REFERENCES bot_project(workspace_id, bot_id, project_id) ON DELETE SET NULL (assigned_bot_id),
  UNIQUE (workspace_id, id),
  CHECK ((github_repo IS NULL AND github_issue_number IS NULL AND github_issue_url IS NULL)
      OR (github_repo IS NOT NULL AND github_issue_number IS NOT NULL))
);

CREATE UNIQUE INDEX board_task_issue ON board_task(workspace_id, project_id, github_repo, github_issue_number)
  WHERE github_repo IS NOT NULL AND github_issue_number IS NOT NULL;
CREATE INDEX board_task_order ON board_task(workspace_id, project_id, column_id, position, id);
