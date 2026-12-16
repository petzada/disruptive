-- 0019: conectores MCP por URL com OAuth (spec M4-01 §0019_conectores_mcp.sql, issue #283).
-- Aditiva e compatível com rollback para a imagem anterior: só cria tabelas novas, que a imagem anterior ignora.
--
-- Nenhum token, segredo de cliente ou `state` em claro fica aqui. Tokens e `client_secret` vão para o Vault com a
-- finalidade `connector` (0018); o verificador PKCE fica selado pelo Vault; o `state` só existe como SHA-256.

-- Cliente OAuth obtido por servidor de autorização (CIMD, DCR ou informado pelo dono), um por emissor e retorno.
CREATE TABLE mcp_oauth_client (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 2048 AND issuer ~ '^https://'),
  redirect_uri text NOT NULL CHECK (char_length(redirect_uri) BETWEEN 1 AND 2048 AND redirect_uri ~ '^https://'),
  client_id text NOT NULL CHECK (char_length(client_id) BETWEEN 1 AND 512),
  -- Vault, finalidade `connector`; nulo para cliente público.
  client_secret_id uuid,
  registration text NOT NULL CHECK (registration IN ('cimd', 'dcr', 'manual')),
  -- Como o endpoint de token reconhece o cliente (RFC 6749 §2.3.1).
  token_auth_method text NOT NULL DEFAULT 'none'
    CHECK (token_auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mcp_oauth_client_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT mcp_oauth_client_issuer_redirect_key UNIQUE (workspace_id, issuer, redirect_uri)
);

-- Um servidor MCP ligado a um projeto de bots.
CREATE TABLE mcp_connector (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9-]{1,23}$'),
  url text NOT NULL CHECK (char_length(url) <= 2048 AND url ~ '^https://'),
  transport text NOT NULL DEFAULT 'streamable_http' CHECK (transport IN ('streamable_http', 'sse')),
  auth_kind text NOT NULL CHECK (auth_kind IN ('none', 'oauth', 'api_key')),
  -- Vault, finalidade `connector` (tokens OAuth ou chave de API); nulo em `none`.
  secret_id uuid,
  state text NOT NULL DEFAULT 'pending_auth' CHECK (state IN ('pending_auth', 'ok', 'expired', 'error', 'disabled')),
  last_checked_at timestamptz,
  tools_synced_at timestamptz,
  error_code text CHECK (error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- Descoberta do OAuth (só metadados públicos): emissor, escopo pedido, cliente usado e validade do token.
  oauth_issuer text CHECK (char_length(oauth_issuer) <= 2048 AND oauth_issuer ~ '^https://'),
  oauth_scope text CHECK (char_length(oauth_scope) <= 2048),
  oauth_client_id uuid,
  token_expires_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  CONSTRAINT mcp_connector_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT mcp_connector_project_fkey FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT mcp_connector_oauth_client_fkey FOREIGN KEY (workspace_id, oauth_client_id)
    REFERENCES mcp_oauth_client (workspace_id, id),
  CONSTRAINT mcp_connector_secret_kind_check CHECK (auth_kind <> 'none' OR secret_id IS NULL)
);
CREATE UNIQUE INDEX mcp_connector_slug_active_idx ON mcp_connector (workspace_id, project_id, slug)
  WHERE removed_at IS NULL;
CREATE INDEX mcp_connector_project_list_idx ON mcp_connector (workspace_id, project_id, created_at, id);

-- Autorização em andamento: uso único, 10 minutos, ligada ao conector e ao dispositivo que iniciou.
CREATE TABLE mcp_oauth_flow (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  connector_id uuid NOT NULL,
  oauth_client_id uuid NOT NULL,
  -- SHA-256 do `state` aleatório de 32 bytes; o `state` em claro nunca é gravado.
  state_hash bytea NOT NULL CHECK (octet_length(state_hash) = 32),
  -- Verificador PKCE selado pelo Vault.
  verifier_ciphertext text NOT NULL CHECK (verifier_ciphertext <> ''),
  device_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mcp_oauth_flow_state_hash_key UNIQUE (state_hash),
  CONSTRAINT mcp_oauth_flow_connector_fkey FOREIGN KEY (workspace_id, connector_id)
    REFERENCES mcp_connector (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT mcp_oauth_flow_client_fkey FOREIGN KEY (workspace_id, oauth_client_id)
    REFERENCES mcp_oauth_client (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT mcp_oauth_flow_device_fkey FOREIGN KEY (workspace_id, device_id)
    REFERENCES device (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX mcp_oauth_flow_connector_idx ON mcp_oauth_flow (workspace_id, connector_id) WHERE used_at IS NULL;

-- Ferramenta descoberta num conector (preenchida pela sincronização da [4.1.3]).
CREATE TABLE mcp_tool (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  connector_id uuid NOT NULL,
  remote_name text NOT NULL CHECK (char_length(remote_name) BETWEEN 1 AND 128),
  name text NOT NULL CHECK (name ~ '^mcp\.[a-z][a-z0-9-]{1,23}\.[a-z0-9_-]{1,34}$'),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
  input_schema jsonb NOT NULL CHECK (pg_column_size(input_schema) <= 32768),
  schema_hash bytea NOT NULL CHECK (octet_length(schema_hash) = 32),
  hints jsonb NOT NULL DEFAULT '{}',
  decision text NOT NULL DEFAULT 'ask' CHECK (decision IN ('ask', 'allow', 'deny')),
  approved_hash bytea CHECK (approved_hash IS NULL OR octet_length(approved_hash) = 32),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  CONSTRAINT mcp_tool_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT mcp_tool_remote_name_key UNIQUE (workspace_id, connector_id, remote_name),
  CONSTRAINT mcp_tool_connector_fkey FOREIGN KEY (workspace_id, connector_id)
    REFERENCES mcp_connector (workspace_id, id) ON DELETE CASCADE
);
