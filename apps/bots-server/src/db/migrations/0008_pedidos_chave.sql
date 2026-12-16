-- 0008_pedidos_chave: pedidos de chave criados pelo gateway para `secret.use` (spec M2-08, issue #224).
-- Aditiva e compatível com rollback: cria apenas a tabela key_request e seus índices.
--
-- Regras invariantes:
-- - Nunca guarda valores de segredos em claro nem cifrados; apenas metadados de vínculo, finalidade e escopo.
-- - Vinculado a workspace, bot, projeto, conversa, run, sessão, call_id e finalidade (`purpose`).
-- - Controle de estado, versão (`version`), expiração (`expires_at`) e retomada única (`resumed_at`).
-- - Nota de ordenação: esta migração roda antes de `0008_vault.sql` na ordem lexicográfica, por isso
--   `requested_secret_id` e `resolved_secret_id` são validados em transação contra `vault_secret` no servidor.

CREATE TABLE key_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id) ON DELETE RESTRICT,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  run_id uuid NOT NULL,
  session_id uuid NOT NULL,
  call_id text NOT NULL CONSTRAINT key_request_call_id_check CHECK (
    char_length(call_id) BETWEEN 1 AND 128
  ),
  purpose text NOT NULL CONSTRAINT key_request_purpose_check CHECK (
    purpose IN ('github_master', 'cloudflare_master', 'environment', 'oauth')
  ),
  secret_name text CONSTRAINT key_request_secret_name_check CHECK (
    secret_name IS NULL OR char_length(btrim(secret_name)) BETWEEN 1 AND 128
  ),
  requested_secret_id uuid,
  state text NOT NULL DEFAULT 'pending' CONSTRAINT key_request_state_check CHECK (
    state IN ('pending', 'resolved', 'denied', 'expired', 'cancelled')
  ),
  version integer NOT NULL DEFAULT 1 CONSTRAINT key_request_version_check CHECK (
    version >= 1
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolved_by_member_id uuid,
  resolved_by_device_id uuid,
  resolved_secret_id uuid,
  resolved_access jsonb,
  resumed_at timestamptz,
  CONSTRAINT key_request_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT key_request_run_call_key UNIQUE (workspace_id, run_id, call_id),
  CONSTRAINT key_request_bot_fkey FOREIGN KEY (workspace_id, bot_id)
    REFERENCES bot (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT key_request_project_fkey FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT key_request_resolved_member_fkey FOREIGN KEY (workspace_id, resolved_by_member_id)
    REFERENCES member (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT key_request_resolved_device_fkey FOREIGN KEY (workspace_id, resolved_by_device_id)
    REFERENCES device (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT key_request_expires_after_created_check CHECK (
    expires_at > created_at
  ),
  CONSTRAINT key_request_resolved_at_check CHECK (
    (state = 'pending' AND resolved_at IS NULL) OR (state <> 'pending' AND resolved_at IS NOT NULL)
  ),
  CONSTRAINT key_request_resolved_binding_check CHECK (
    (state = 'resolved' AND resolved_secret_id IS NOT NULL AND resolved_access IS NOT NULL)
    OR (state <> 'resolved' AND resolved_secret_id IS NULL AND resolved_access IS NULL)
  ),
  CONSTRAINT key_request_resumed_check CHECK (
    resumed_at IS NULL OR state = 'resolved'
  )
);

CREATE INDEX key_request_workspace_list_idx
  ON key_request (workspace_id, created_at ASC, id ASC);

CREATE INDEX key_request_workspace_state_idx
  ON key_request (workspace_id, state, created_at ASC, id ASC);

CREATE INDEX key_request_pending_expires_idx
  ON key_request (workspace_id, expires_at)
  WHERE state = 'pending';

CREATE INDEX key_request_run_idx
  ON key_request (workspace_id, run_id, created_at ASC);
