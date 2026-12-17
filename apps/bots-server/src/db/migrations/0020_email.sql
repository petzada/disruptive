-- 0020: contas de e-mail IMAP/SMTP por projeto de bots (spec M4-02 §Modelo de dados e migrações, issue #286).
-- Aditiva e compatível com rollback para a imagem anterior: só cria tabelas novas e adiciona a `decision_draft` duas
-- colunas anuláveis, que a imagem anterior ignora.
--
-- Entra fora de ordem (depois da 0021, 0024 e 0025 em bancos já migrados): o migrador aplica as pendentes, e nada aqui
-- depende de objetos dessas migrações.
--
-- Nenhuma senha fica aqui: a senha de app vai para o Vault (finalidade `connector`, concessão ao projeto) e a conta
-- guarda só o `secret_id`. Endereços de terceiros só aparecem no escopo de destinatários e na fila de envio.

-- Conta de e-mail ligada a um projeto de bots.
CREATE TABLE mail_account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 60),
  -- Normalizado em minúsculas pelo servidor.
  address text NOT NULL CHECK (char_length(address) <= 254 AND address = lower(address)),
  imap_host text NOT NULL CHECK (char_length(imap_host) BETWEEN 1 AND 253),
  imap_port integer NOT NULL DEFAULT 993 CHECK (imap_port = 993),
  smtp_host text NOT NULL CHECK (char_length(smtp_host) BETWEEN 1 AND 253),
  smtp_port integer NOT NULL CHECK (smtp_port IN (465, 587)),
  username text NOT NULL CHECK (char_length(username) BETWEEN 1 AND 254),
  -- Vault, finalidade `connector`, com concessão ao projeto da conta. O valor nunca sai do servidor.
  secret_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'unchecked'
    CHECK (state IN ('unchecked', 'ok', 'invalid', 'unavailable', 'disabled')),
  -- Código curto do último teste que falhou (nunca texto do provedor).
  error_code text CHECK (error_code IN ('auth_failed', 'tls_failed', 'unreachable', 'timeout', 'blocked')),
  last_checked_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  CONSTRAINT mail_account_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT mail_account_workspace_id_id_project_key UNIQUE (workspace_id, id, project_id),
  CONSTRAINT mail_account_project_fkey FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX mail_account_address_active_idx ON mail_account (workspace_id, project_id, address)
  WHERE removed_at IS NULL;
CREATE INDEX mail_account_project_list_idx ON mail_account (workspace_id, project_id, created_at, id);

-- Quais bots do projeto usam a conta. A conta e o vínculo do bot têm de ser do mesmo projeto.
CREATE TABLE mail_bot_access (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  can_read boolean NOT NULL DEFAULT false,
  can_send boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mail_bot_access_pkey PRIMARY KEY (workspace_id, account_id, bot_id),
  CONSTRAINT mail_bot_access_account_fkey FOREIGN KEY (workspace_id, account_id, project_id)
    REFERENCES mail_account (workspace_id, id, project_id) ON DELETE CASCADE,
  CONSTRAINT mail_bot_access_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE
);
CREATE INDEX mail_bot_access_bot_idx ON mail_bot_access (workspace_id, bot_id, project_id);

-- Destinatários para os quais o bot envia sem pedir: endereço exato ou `@dominio` exato, sem curinga de subdomínio.
CREATE TABLE mail_recipient_scope (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  pattern text NOT NULL CHECK (
    char_length(pattern) <= 254
    AND pattern ~ '^([^@\s]+@[a-z0-9.-]+\.[a-z]{2,}|@[a-z0-9.-]+\.[a-z]{2,})$'
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mail_recipient_scope_pattern_key UNIQUE (workspace_id, account_id, bot_id, pattern),
  CONSTRAINT mail_recipient_scope_access_fkey FOREIGN KEY (workspace_id, account_id, bot_id)
    REFERENCES mail_bot_access (workspace_id, account_id, bot_id) ON DELETE CASCADE
);

-- Estado do gatilho de rotina `email` (preenchido pela [4.2.2]).
CREATE TABLE mail_watch (
  routine_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  folder text NOT NULL DEFAULT 'INBOX' CHECK (char_length(folder) BETWEEN 1 AND 255),
  uid_validity bigint,
  last_uid bigint,
  last_polled_at timestamptz,
  error_code text CHECK (error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT mail_watch_routine_fkey FOREIGN KEY (workspace_id, routine_id)
    REFERENCES routine (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT mail_watch_account_fkey FOREIGN KEY (workspace_id, account_id)
    REFERENCES mail_account (workspace_id, id) ON DELETE CASCADE
);

-- Deduplicação por mensagem e rotina: SHA-256 de `Message-ID` (ou de `uid_validity:uid` sem `Message-ID`).
CREATE TABLE mail_seen (
  workspace_id uuid NOT NULL,
  routine_id uuid NOT NULL,
  message_key bytea NOT NULL CHECK (octet_length(message_key) = 32),
  seen_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mail_seen_pkey PRIMARY KEY (workspace_id, routine_id, message_key),
  CONSTRAINT mail_seen_routine_fkey FOREIGN KEY (workspace_id, routine_id)
    REFERENCES routine (workspace_id, id) ON DELETE CASCADE
);

-- Envio que acontece uma única vez (preenchido pela [4.2.2]): chamada de ferramenta aprovada ou rascunho aprovado.
CREATE TABLE mail_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  run_id uuid,
  call_id text CHECK (char_length(call_id) BETWEEN 1 AND 128),
  draft_id uuid,
  recipients text[] NOT NULL CHECK (cardinality(recipients) BETWEEN 1 AND 10),
  subject text NOT NULL CHECK (char_length(subject) <= 256),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 65536),
  in_reply_to text CHECK (char_length(in_reply_to) <= 998),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sending', 'sent', 'failed')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error_code text CHECK (error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CONSTRAINT mail_outbox_origin_check CHECK (run_id IS NOT NULL OR draft_id IS NOT NULL),
  CONSTRAINT mail_outbox_call_check CHECK ((run_id IS NULL) = (call_id IS NULL)),
  CONSTRAINT mail_outbox_account_fkey FOREIGN KEY (workspace_id, account_id)
    REFERENCES mail_account (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT mail_outbox_bot_fkey FOREIGN KEY (workspace_id, bot_id)
    REFERENCES bot (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX mail_outbox_call_idx ON mail_outbox (workspace_id, run_id, call_id) WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX mail_outbox_draft_idx ON mail_outbox (workspace_id, draft_id) WHERE draft_id IS NOT NULL;
CREATE INDEX mail_outbox_pending_idx ON mail_outbox (created_at, id) WHERE state IN ('queued', 'sending');

-- Rascunho de e-mail (ou de WhatsApp, spec M4-03): a conta de origem e a mensagem respondida. Anuláveis.
ALTER TABLE decision_draft ADD COLUMN account_id uuid;
ALTER TABLE decision_draft ADD COLUMN in_reply_to text CHECK (char_length(in_reply_to) <= 998);
