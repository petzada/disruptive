-- M3-01, #234. A imagem anterior pode ignorar as duas tabelas.
CREATE TABLE project_repo (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  repo text NOT NULL CHECK (
    repo ~ '^[a-z0-9_.-]+/[a-z0-9_.-]+$'
    AND repo !~ '([.][.]|^[.]/|/[.]$|[.]git$)'
  ),
  default_branch text CHECK (char_length(default_branch) <= 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, project_id) REFERENCES project (workspace_id, id) ON DELETE CASCADE,
  UNIQUE (workspace_id, project_id, repo),
  UNIQUE (workspace_id, id)
);

CREATE TABLE bot_git_permission (
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  git_read boolean NOT NULL DEFAULT false,
  git_write boolean NOT NULL DEFAULT false CHECK (NOT git_write OR git_read),
  allow_merge boolean NOT NULL DEFAULT false,
  allow_deploy boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, bot_id),
  FOREIGN KEY (workspace_id, bot_id) REFERENCES bot (workspace_id, id) ON DELETE CASCADE
);
