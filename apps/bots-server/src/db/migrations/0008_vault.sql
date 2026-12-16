-- O id é gerado antes de selar e autenticado como AAD. A versão da linha independe do formato.
CREATE TABLE vault_secret (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id),
  name text NOT NULL CHECK (btrim(name) <> ''),
  type text NOT NULL CHECK (type IN ('github_token', 'api_key', 'oauth', 'env_bundle', 'custom')),
  ciphertext text NOT NULL CHECK (ciphertext <> ''),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vault_secret_workspace_created_idx ON vault_secret (workspace_id, created_at, id);
