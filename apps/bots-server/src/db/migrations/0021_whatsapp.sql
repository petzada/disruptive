-- 0021: WhatsApp (spec M4-03 §Modelo de dados, issue #289).
-- Aditiva e compatível com rollback para a imagem anterior: só cria tabelas novas, que a imagem anterior ignora.
--
-- Segredos (chave do WhatsMiau, token da instância e token do webhook) ficam no Vault, com finalidade `connector`;
-- aqui só há os ids e o SHA-256 do token do caminho. O texto das mensagens de terceiros é não confiável.

-- O número do dono. No MVP, um por workspace (índice único parcial sobre as contas não removidas).
CREATE TABLE whatsapp_account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  gateway text NOT NULL DEFAULT 'whatsmiau' CHECK (gateway IN ('whatsmiau')),
  instance_id text CHECK (char_length(instance_id) BETWEEN 1 AND 128),
  api_secret_id uuid NOT NULL,
  instance_secret_id uuid,
  webhook_secret_id uuid NOT NULL,
  webhook_token_hash bytea NOT NULL CHECK (octet_length(webhook_token_hash) = 32),
  owner_jid text CHECK (char_length(owner_jid) <= 128),
  state text NOT NULL DEFAULT 'pending_qr'
    CHECK (state IN ('pending_qr', 'connecting', 'connected', 'logged_out', 'error')),
  history_imported_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  CONSTRAINT whatsapp_account_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT whatsapp_account_webhook_token_hash_key UNIQUE (webhook_token_hash)
);
CREATE UNIQUE INDEX whatsapp_account_one_active_idx ON whatsapp_account (workspace_id) WHERE removed_at IS NULL;

-- Conversa ou grupo. `owner_only`: grupo cujo único humano é o dono, conferido a cada mudança de participantes.
CREATE TABLE whatsapp_chat (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  jid text NOT NULL CHECK (char_length(jid) BETWEEN 1 AND 128),
  kind text NOT NULL CHECK (kind IN ('self', 'direct', 'group')),
  name text NOT NULL DEFAULT '' CHECK (char_length(name) <= 120),
  owner_only boolean NOT NULL DEFAULT false,
  last_message_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Só grupo pode ser "só do dono"; a conversa comigo mesmo já é do dono pelo tipo.
  CONSTRAINT whatsapp_chat_owner_only_check CHECK (NOT owner_only OR kind = 'group'),
  CONSTRAINT whatsapp_chat_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT whatsapp_chat_jid_key UNIQUE (workspace_id, account_id, jid),
  CONSTRAINT whatsapp_chat_account_fkey FOREIGN KEY (workspace_id, account_id)
    REFERENCES whatsapp_account (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX whatsapp_chat_recent_idx ON whatsapp_chat (workspace_id, last_message_at DESC NULLS LAST, id DESC);

-- Todas as mensagens ficam no Postgres. O texto é conteúdo externo: nunca vai a log, auditoria nem evento.
CREATE TABLE whatsapp_message (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  chat_id uuid NOT NULL,
  remote_id text NOT NULL CHECK (char_length(remote_id) BETWEEN 1 AND 128),
  from_me boolean NOT NULL,
  sender_jid text CHECK (char_length(sender_jid) <= 128),
  sender_name text CHECK (char_length(sender_name) <= 120),
  kind text NOT NULL CHECK (kind IN ('text', 'image', 'audio', 'video', 'document', 'sticker', 'other')),
  text text NOT NULL DEFAULT '' CHECK (char_length(text) <= 65536),
  sent_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_message_remote_key UNIQUE (workspace_id, chat_id, remote_id),
  CONSTRAINT whatsapp_message_chat_fkey FOREIGN KEY (workspace_id, chat_id)
    REFERENCES whatsapp_chat (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX whatsapp_message_chat_sent_idx ON whatsapp_message (workspace_id, chat_id, sent_at DESC, id DESC);

-- Conversas do dono ligadas a bots. Só `self` ou grupo `owner_only`, conferido no servidor (o tipo mora na conversa e
-- pode mudar). Um grupo liga exatamente um bot; a conversa comigo mesmo liga vários.
CREATE TABLE whatsapp_link (
  workspace_id uuid NOT NULL,
  chat_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_link_pkey PRIMARY KEY (workspace_id, chat_id, bot_id),
  CONSTRAINT whatsapp_link_chat_fkey FOREIGN KEY (workspace_id, chat_id)
    REFERENCES whatsapp_chat (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT whatsapp_link_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE
);

-- Nível de um bot numa conversa de terceiros, por projeto. Sem linha, `blocked`.
CREATE TABLE whatsapp_scope (
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  chat_id uuid NOT NULL,
  level text NOT NULL CHECK (level IN ('blocked', 'draft', 'auto')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_scope_pkey PRIMARY KEY (workspace_id, project_id, bot_id, chat_id),
  CONSTRAINT whatsapp_scope_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE,
  CONSTRAINT whatsapp_scope_chat_fkey FOREIGN KEY (workspace_id, chat_id)
    REFERENCES whatsapp_chat (workspace_id, id) ON DELETE CASCADE
);
-- No máximo um bot responde sozinho em cada conversa.
CREATE UNIQUE INDEX whatsapp_scope_one_auto_idx ON whatsapp_scope (workspace_id, chat_id) WHERE level = 'auto';
CREATE INDEX whatsapp_scope_bot_idx ON whatsapp_scope (workspace_id, project_id, bot_id);

-- Padrão para conversas novas, por bot e projeto. `auto` nunca é padrão.
CREATE TABLE whatsapp_default (
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  account_id uuid NOT NULL,
  level text NOT NULL DEFAULT 'blocked' CHECK (level IN ('blocked', 'draft')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_default_pkey PRIMARY KEY (workspace_id, project_id, bot_id, account_id),
  CONSTRAINT whatsapp_default_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE,
  CONSTRAINT whatsapp_default_account_fkey FOREIGN KEY (workspace_id, account_id)
    REFERENCES whatsapp_account (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX whatsapp_default_account_idx ON whatsapp_default (workspace_id, account_id) WHERE level = 'draft';

-- Fila de envio humanizada e única (usada a partir do motor, [4.3.3]).
CREATE TABLE whatsapp_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  chat_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  run_id uuid,
  call_id text CHECK (char_length(call_id) BETWEEN 1 AND 128),
  draft_id uuid,
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 4096),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sending', 'sent', 'failed', 'cancelled')),
  not_before timestamptz NOT NULL,
  remote_id text CHECK (char_length(remote_id) <= 128),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error_code text CHECK (char_length(error_code) <= 64),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_outbox_origin_check CHECK ((run_id IS NULL) = (call_id IS NULL)),
  CONSTRAINT whatsapp_outbox_chat_fkey FOREIGN KEY (workspace_id, chat_id)
    REFERENCES whatsapp_chat (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT whatsapp_outbox_bot_fkey FOREIGN KEY (workspace_id, bot_id)
    REFERENCES bot (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX whatsapp_outbox_call_idx ON whatsapp_outbox (workspace_id, run_id, call_id)
  WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX whatsapp_outbox_draft_idx ON whatsapp_outbox (workspace_id, draft_id) WHERE draft_id IS NOT NULL;
CREATE INDEX whatsapp_outbox_due_idx ON whatsapp_outbox (not_before, id) WHERE state = 'queued';

-- Código de aprovação enviado na conversa comigo mesmo (usado a partir de [4.3.3]). Só o hash do código.
CREATE TABLE whatsapp_prompt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  approval_id uuid NOT NULL,
  code_hash bytea NOT NULL CHECK (octet_length(code_hash) = 32),
  failed_attempts smallint NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_prompt_approval_fkey FOREIGN KEY (workspace_id, approval_id)
    REFERENCES tool_approval (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX whatsapp_prompt_open_idx ON whatsapp_prompt (workspace_id, expires_at) WHERE used_at IS NULL;
