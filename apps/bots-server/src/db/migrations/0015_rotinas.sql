-- M3-05. A imagem anterior ignora as definições, propostas e execuções.
CREATE TABLE routine (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  prompt text NOT NULL CHECK (char_length(btrim(prompt)) BETWEEN 1 AND 8000),
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('cron','github','webhook','email')),
  trigger_config jsonb NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused')),
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_run_status text CHECK (last_run_status IN ('succeeded','failed','waiting','cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id,id),
  FOREIGN KEY (workspace_id,bot_id,project_id) REFERENCES bot_project(workspace_id,bot_id,project_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,conversation_id) REFERENCES conversation(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX routine_due_idx ON routine(next_run_at) WHERE state='active';
CREATE INDEX routine_list_idx ON routine(workspace_id,created_at DESC,id DESC);

CREATE TABLE routine_preapproval (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  routine_id uuid NOT NULL,
  tool text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  target_pattern text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (workspace_id,routine_id,tool,target_pattern),
  FOREIGN KEY (workspace_id,routine_id) REFERENCES routine(workspace_id,id) ON DELETE CASCADE
);

CREATE TABLE routine_proposal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  run_id uuid NOT NULL,
  call_id text NOT NULL,
  draft jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','accepted','rejected','expired')),
  routine_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  UNIQUE (workspace_id,run_id,call_id),
  FOREIGN KEY (workspace_id,bot_id,project_id) REFERENCES bot_project(workspace_id,bot_id,project_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,conversation_id) REFERENCES conversation(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,routine_id) REFERENCES routine(workspace_id,id) ON DELETE SET NULL (routine_id)
);
CREATE INDEX routine_proposal_list_idx ON routine_proposal(workspace_id,created_at DESC,id DESC);

CREATE TABLE routine_run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  routine_id uuid NOT NULL,
  run_id uuid UNIQUE,
  trigger_source text NOT NULL CHECK (trigger_source IN ('cron','github','webhook','manual')),
  delivery_id text,
  status text NOT NULL CHECK (status IN ('queued','running','waiting','succeeded','failed','cancelled')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  error_code text,
  FOREIGN KEY (workspace_id,routine_id) REFERENCES routine(workspace_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX routine_delivery_idx ON routine_run(workspace_id,routine_id,delivery_id) WHERE delivery_id IS NOT NULL;
CREATE UNIQUE INDEX routine_active_idx ON routine_run(workspace_id,routine_id) WHERE status IN ('queued','running','waiting');
CREATE INDEX routine_history_idx ON routine_run(workspace_id,routine_id,started_at DESC,id DESC);

CREATE TABLE webhook_endpoint (
  hook_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  routine_id uuid NOT NULL,
  secret_id uuid NOT NULL,
  UNIQUE (workspace_id,routine_id),
  FOREIGN KEY (workspace_id,routine_id) REFERENCES routine(workspace_id,id) ON DELETE CASCADE
);

-- O Vault pode estar ausente durante o rollback isolado da 0008.
DO $$
BEGIN
  IF to_regclass('vault_secret') IS NOT NULL THEN
    ALTER TABLE webhook_endpoint ADD CONSTRAINT webhook_endpoint_secret_fkey
      FOREIGN KEY (workspace_id,secret_id) REFERENCES vault_secret(workspace_id,id);
  END IF;
END $$;
