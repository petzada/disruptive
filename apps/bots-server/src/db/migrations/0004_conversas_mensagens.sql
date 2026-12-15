-- 0004: conversas (DM), mensagens, respostas em thread, chaves de idempotência e autorização da reserva (spec M2-05, issue #168).
-- Aditiva: só adiciona coluna com default e novas tabelas/índices, compatível com rollback para a imagem da 0003.
-- Toda tabela filha carrega workspace_id e usa chaves estrangeiras compostas para impedir vazamento entre workspaces.

ALTER TABLE bot
  ADD COLUMN fallback_authorized boolean NOT NULL DEFAULT false;

CREATE TABLE conversation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'dm' CONSTRAINT conversation_kind_check CHECK (kind IN ('dm')),
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT conversation_dm_scope_key UNIQUE (workspace_id, bot_id, project_id),
  CONSTRAINT conversation_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE
);

CREATE INDEX conversation_workspace_updated_idx
  ON conversation (workspace_id, updated_at DESC, id DESC);

CREATE TABLE message (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  parent_id uuid,
  role text NOT NULL CONSTRAINT message_role_check CHECK (role IN ('owner', 'bot', 'tool')),
  text text NOT NULL CONSTRAINT message_text_check CHECK (char_length(text) <= 100000),
  client_message_id uuid,
  run_id uuid,
  source text CONSTRAINT message_source_check CHECK (
    source IS NULL OR char_length(btrim(source)) BETWEEN 1 AND 120
  ),
  untrusted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT message_workspace_conversation_id_key UNIQUE (workspace_id, conversation_id, id),
  CONSTRAINT message_conversation_fkey FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES conversation (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT message_parent_fkey FOREIGN KEY (workspace_id, conversation_id, parent_id)
    REFERENCES message (workspace_id, conversation_id, id) ON DELETE CASCADE,
  CONSTRAINT message_parent_not_self_check CHECK (parent_id IS NULL OR parent_id <> id)
);

CREATE UNIQUE INDEX message_client_dedup_idx
  ON message (workspace_id, conversation_id, client_message_id)
  WHERE client_message_id IS NOT NULL;

CREATE INDEX message_conversation_order_idx
  ON message (workspace_id, conversation_id, created_at ASC, id ASC);

CREATE INDEX message_parent_idx
  ON message (workspace_id, conversation_id, parent_id, created_at ASC, id ASC)
  WHERE parent_id IS NOT NULL;

CREATE TABLE idempotency_key (
  workspace_id uuid NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  actor_key text NOT NULL CONSTRAINT idempotency_key_actor_check CHECK (char_length(btrim(actor_key)) BETWEEN 1 AND 120),
  operation text NOT NULL CONSTRAINT idempotency_key_operation_check CHECK (char_length(btrim(operation)) BETWEEN 1 AND 120),
  key uuid NOT NULL,
  body_hash bytea NOT NULL CONSTRAINT idempotency_key_body_hash_check CHECK (octet_length(body_hash) = 32),
  status smallint NOT NULL CONSTRAINT idempotency_key_status_check CHECK (status BETWEEN 200 AND 599),
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT idempotency_key_pkey PRIMARY KEY (workspace_id, actor_key, operation, key)
);

CREATE INDEX idempotency_key_created_idx ON idempotency_key (created_at);
