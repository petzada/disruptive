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

-- Campos de bot no formato do contrato (Bot = {name, face:{color, accessory}, brain:{kind, model}, fallback?}).
-- Cada CHECK termina em IS TRUE: um campo ausente, JSON null ou de outro tipo dá NULL e precisa reprovar.
CREATE TABLE bot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  name text NOT NULL CONSTRAINT bot_name_check CHECK (
    (char_length(name) <= 40 AND char_length(btrim(name)) >= 1) IS TRUE
  ),
  face jsonb NOT NULL CONSTRAINT bot_face_check CHECK (
    (
      jsonb_typeof(face) = 'object'
      AND jsonb_typeof(face -> 'color') = 'string'
      AND char_length(btrim(face ->> 'color')) BETWEEN 1 AND 64
      AND jsonb_typeof(face -> 'accessory') = 'string'
      AND char_length(btrim(face ->> 'accessory')) BETWEEN 1 AND 64
    ) IS TRUE
  ),
  description text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',
  brain jsonb NOT NULL CONSTRAINT bot_brain_check CHECK (
    (
      jsonb_typeof(brain) = 'object'
      AND jsonb_typeof(brain -> 'kind') = 'string'
      AND brain ->> 'kind' IN ('claude', 'acp', 'api')
      AND jsonb_typeof(brain -> 'model') = 'string'
      AND char_length(btrim(brain ->> 'model')) BETWEEN 1 AND 200
    ) IS TRUE
  ),
  -- Opcional: SQL NULL quando não há reserva. JSON null, objeto vazio ou campos inválidos reprovam.
  fallback jsonb CONSTRAINT bot_fallback_check CHECK (
    fallback IS NULL
    OR (
      jsonb_typeof(fallback) = 'object'
      AND jsonb_typeof(fallback -> 'kind') = 'string'
      AND fallback ->> 'kind' IN ('claude', 'acp', 'api')
      AND jsonb_typeof(fallback -> 'model') = 'string'
      AND char_length(btrim(fallback ->> 'model')) BETWEEN 1 AND 200
    ) IS TRUE
  ),
  status text NOT NULL DEFAULT 'stopped' CONSTRAINT bot_status_check CHECK (
    status IN ('starting', 'idle', 'busy', 'waiting', 'stopped', 'failed')
  ),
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
