-- A rotação substitui o envelope e incrementa version na mesma linha: id (AAD) e tipo (HKDF) estáveis.
-- Sem concessões implícitas, inclusive para registros anteriores à migração.
ALTER TABLE vault_secret
  ADD COLUMN revoked_at timestamptz,
  ADD COLUMN purpose text CHECK (purpose IN ('github_master','cloudflare_master','environment','oauth')),
  ADD CONSTRAINT vault_secret_workspace_id_key UNIQUE (workspace_id, id);

CREATE TABLE vault_grant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  secret_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('github_master','cloudflare_master','environment','oauth')),
  bot_id uuid,
  project_id uuid,
  all_bots boolean NOT NULL DEFAULT false,
  ade boolean NOT NULL DEFAULT false,
  CHECK (num_nonnulls(bot_id, project_id) + all_bots::int + ade::int = 1),
  FOREIGN KEY (workspace_id, secret_id) REFERENCES vault_secret(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, bot_id) REFERENCES bot(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, project_id) REFERENCES project(workspace_id, id) ON DELETE CASCADE,
  UNIQUE NULLS NOT DISTINCT (secret_id, purpose, bot_id, project_id, all_bots, ade)
);
