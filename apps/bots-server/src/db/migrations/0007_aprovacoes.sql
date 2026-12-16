-- 0007_aprovacoes: persistência, decisão única, consumo único e reconciliação de aprovações (spec M2-07, issue #175).
-- Aditiva: cria apenas a tabela tool_approval e seus índices. Compatível com rollback da imagem anterior.
--
-- Regras invariantes:
-- - Guarda apenas o resumo criptográfico SHA-256 dos parâmetros (`args_hash`), nunca os argumentos em claro.
-- - Vínculo de escopo por workspace (bot, projeto, conversa, turno, sessão, call_id e ferramenta).
-- - Decisão única do dono com controle de versão (`version`), validade inicial de 15 min (`expires_at`) e
--   rastreabilidade de quem decidiu (membro/dispositivo) sem expor dados sensíveis.
-- - Consumo único (`consumed_at`) e controle de efeito externo incerto (`execution_state = 'uncertain'`),
--   impedindo repetição até reconciliação explícita (`execution_state = 'reconciled'`).

CREATE TABLE tool_approval (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id) ON DELETE RESTRICT,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  run_id uuid NOT NULL,
  session_id uuid NOT NULL,
  call_id text NOT NULL CONSTRAINT tool_approval_call_id_check CHECK (
    char_length(call_id) BETWEEN 1 AND 128
  ),
  tool text NOT NULL CONSTRAINT tool_approval_tool_check CHECK (
    tool ~ '^[a-z][a-z0-9_.-]{0,63}$'
  ),
  tool_class text NOT NULL CONSTRAINT tool_approval_tool_class_check CHECK (
    tool_class IN ('read', 'scoped_write', 'spend', 'external_send', 'sensitive', 'merge', 'deploy', 'internet')
  ),
  action text NOT NULL CONSTRAINT tool_approval_action_check CHECK (
    char_length(btrim(action)) BETWEEN 1 AND 128
  ),
  target text NOT NULL CONSTRAINT tool_approval_target_check CHECK (
    char_length(btrim(target)) BETWEEN 1 AND 256
  ),
  risk text NOT NULL CONSTRAINT tool_approval_risk_check CHECK (
    risk IN ('low', 'medium', 'high')
  ),
  cost text CONSTRAINT tool_approval_cost_check CHECK (
    cost IS NULL OR char_length(btrim(cost)) BETWEEN 1 AND 64
  ),
  approval_reason text NOT NULL CONSTRAINT tool_approval_reason_check CHECK (
    approval_reason IN ('spend_requires_decision', 'external_send_outside_scope', 'sensitive_action')
  ),
  origin_kind text NOT NULL CONSTRAINT tool_approval_origin_kind_check CHECK (
    origin_kind IN ('owner', 'routine', 'web', 'email', 'whatsapp')
  ),
  origin_untrusted boolean NOT NULL DEFAULT false,
  args_hash text NOT NULL CONSTRAINT tool_approval_args_hash_check CHECK (
    args_hash ~ '^[0-9a-f]{64}$'
  ),
  state text NOT NULL DEFAULT 'pending' CONSTRAINT tool_approval_state_check CHECK (
    state IN ('pending', 'approved', 'denied', 'expired', 'cancelled')
  ),
  version integer NOT NULL DEFAULT 1 CONSTRAINT tool_approval_version_check CHECK (
    version >= 1
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  decided_by_member_id uuid,
  decided_by_device_id uuid,
  decision_reason text CONSTRAINT tool_approval_decision_reason_check CHECK (
    decision_reason IS NULL OR char_length(decision_reason) <= 1000
  ),
  consumed_at timestamptz,
  execution_state text NOT NULL DEFAULT 'none' CONSTRAINT tool_approval_execution_state_check CHECK (
    execution_state IN ('none', 'running', 'succeeded', 'failed', 'uncertain', 'reconciled')
  ),
  reconciled_at timestamptz,
  reconciled_by_member_id uuid,
  reconciled_by_device_id uuid,
  reconciled_outcome text CONSTRAINT tool_approval_reconciled_outcome_check CHECK (
    reconciled_outcome IS NULL OR reconciled_outcome IN ('succeeded', 'failed', 'cancelled')
  ),
  CONSTRAINT tool_approval_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT tool_approval_run_call_key UNIQUE (workspace_id, run_id, call_id),
  CONSTRAINT tool_approval_bot_fkey FOREIGN KEY (workspace_id, bot_id)
    REFERENCES bot (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT tool_approval_project_fkey FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT tool_approval_decided_member_fkey FOREIGN KEY (workspace_id, decided_by_member_id)
    REFERENCES member (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT tool_approval_decided_device_fkey FOREIGN KEY (workspace_id, decided_by_device_id)
    REFERENCES device (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT tool_approval_reconciled_member_fkey FOREIGN KEY (workspace_id, reconciled_by_member_id)
    REFERENCES member (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT tool_approval_reconciled_device_fkey FOREIGN KEY (workspace_id, reconciled_by_device_id)
    REFERENCES device (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT tool_approval_expires_after_created_check CHECK (
    expires_at > created_at
  ),
  CONSTRAINT tool_approval_decided_at_check CHECK (
    (state = 'pending' AND decided_at IS NULL) OR (state <> 'pending' AND decided_at IS NOT NULL)
  ),
  CONSTRAINT tool_approval_consumed_check CHECK (
    consumed_at IS NULL OR state = 'approved'
  ),
  CONSTRAINT tool_approval_reconciled_check CHECK (
    (execution_state <> 'reconciled' AND reconciled_at IS NULL AND reconciled_outcome IS NULL)
    OR (execution_state = 'reconciled' AND reconciled_at IS NOT NULL AND reconciled_outcome IS NOT NULL)
  )
);

CREATE INDEX tool_approval_workspace_list_idx
  ON tool_approval (workspace_id, created_at ASC, id ASC);

CREATE INDEX tool_approval_workspace_state_idx
  ON tool_approval (workspace_id, state, created_at ASC, id ASC);

CREATE INDEX tool_approval_pending_expires_idx
  ON tool_approval (workspace_id, expires_at)
  WHERE state = 'pending';

CREATE INDEX tool_approval_run_idx
  ON tool_approval (workspace_id, run_id, created_at ASC);

CREATE INDEX tool_approval_uncertain_scope_idx
  ON tool_approval (workspace_id, bot_id, project_id, tool, args_hash)
  WHERE execution_state = 'uncertain';
