-- 0001: schema inicial do bots-server (spec M2-02, issue #157).
-- Workspace, membro dono, projetos (com o Pessoal), bots, bot_project e dispositivos.
-- Toda tabela filha carrega workspace_id, e as chaves estrangeiras compostas (workspace_id, id)
-- impedem que um registro aponte para outro de outro workspace.
-- Nenhum dado é semeado aqui: o dono, o workspace e o Pessoal nascem no bootstrap (#158).

CREATE TABLE workspace (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE member (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  email text NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
  role text NOT NULL CHECK (role IN ('owner')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT member_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT member_workspace_id_email_key UNIQUE (workspace_id, email)
);

-- Um único dono por workspace.
CREATE UNIQUE INDEX member_one_owner_idx ON member (workspace_id) WHERE role = 'owner';

CREATE TABLE project (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  personal boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT project_workspace_id_name_key UNIQUE (workspace_id, name)
);

-- Um único projeto Pessoal por workspace.
CREATE UNIQUE INDEX project_one_personal_idx ON project (workspace_id) WHERE personal;

CREATE TABLE bot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  face jsonb NOT NULL CHECK (jsonb_typeof(face) = 'object'),
  description text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',
  brain jsonb NOT NULL CHECK (jsonb_typeof(brain) = 'object' AND brain ->> 'kind' IN ('claude', 'acp', 'api')),
  fallback jsonb CHECK (fallback IS NULL OR (jsonb_typeof(fallback) = 'object' AND fallback ->> 'kind' IN ('claude', 'acp', 'api'))),
  status text NOT NULL DEFAULT 'stopped' CHECK (status IN ('starting', 'idle', 'busy', 'waiting', 'stopped', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bot_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT bot_workspace_id_name_key UNIQUE (workspace_id, name)
);

CREATE TABLE bot_project (
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bot_project_pkey PRIMARY KEY (workspace_id, bot_id, project_id),
  CONSTRAINT bot_project_bot_fkey FOREIGN KEY (workspace_id, bot_id)
    REFERENCES bot (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT bot_project_project_fkey FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX bot_project_project_idx ON bot_project (workspace_id, project_id);

CREATE TABLE device (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  member_id uuid NOT NULL,
  label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 60),
  kind text NOT NULL CHECK (kind IN ('desktop', 'pwa')),
  -- Só o resumo SHA-256 do token aleatório do dispositivo; o token nunca é gravado.
  token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT device_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT device_token_hash_key UNIQUE (token_hash),
  CONSTRAINT device_member_fkey FOREIGN KEY (workspace_id, member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX device_member_idx ON device (workspace_id, member_id);
