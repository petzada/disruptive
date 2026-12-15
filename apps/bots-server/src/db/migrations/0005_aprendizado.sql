-- 0005: aprendizado com correções e recusas e propostas versionadas de instruções (spec M2-06, issue #172).
-- Aditiva: adiciona coluna com default em bot e novas tabelas/índices, compatível com a imagem anterior.
-- Toda tabela filha carrega workspace_id e usa chaves estrangeiras compostas para impedir vazamento entre workspaces.

ALTER TABLE bot
  ADD COLUMN instructions_version integer NOT NULL DEFAULT 1
    CONSTRAINT bot_instructions_version_check CHECK (instructions_version >= 1);

CREATE TABLE bot_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid NOT NULL,
  run_id uuid,
  kind text NOT NULL CONSTRAINT bot_feedback_kind_check CHECK (kind IN ('correction', 'refusal')),
  text text CONSTRAINT bot_feedback_text_check CHECK (
    text IS NULL OR char_length(btrim(text)) BETWEEN 1 AND 8000
  ),
  external boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bot_feedback_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT bot_feedback_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE,
  CONSTRAINT bot_feedback_conversation_fkey FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES conversation (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT bot_feedback_message_fkey FOREIGN KEY (workspace_id, conversation_id, message_id)
    REFERENCES message (workspace_id, conversation_id, id) ON DELETE CASCADE
);

CREATE INDEX bot_feedback_scope_idx
  ON bot_feedback (workspace_id, bot_id, project_id, created_at DESC);

CREATE INDEX bot_feedback_message_idx
  ON bot_feedback (workspace_id, message_id);

CREATE TABLE instruction_proposal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid NOT NULL,
  run_id uuid,
  feedback_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT instruction_proposal_kind_check CHECK (kind IN ('correction', 'refusal')),
  before_instructions text NOT NULL CONSTRAINT instruction_proposal_before_check CHECK (
    char_length(before_instructions) <= 100000
  ),
  after_instructions text NOT NULL CONSTRAINT instruction_proposal_after_check CHECK (
    char_length(after_instructions) <= 100000
  ),
  base_version integer NOT NULL CONSTRAINT instruction_proposal_base_version_check CHECK (base_version >= 1),
  state text NOT NULL DEFAULT 'pending' CONSTRAINT instruction_proposal_state_check CHECK (
    state IN ('pending', 'accepted', 'rejected', 'obsolete')
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CONSTRAINT instruction_proposal_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT instruction_proposal_feedback_key UNIQUE (workspace_id, feedback_id),
  CONSTRAINT instruction_proposal_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE,
  CONSTRAINT instruction_proposal_conversation_fkey FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES conversation (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT instruction_proposal_message_fkey FOREIGN KEY (workspace_id, conversation_id, message_id)
    REFERENCES message (workspace_id, conversation_id, id) ON DELETE CASCADE,
  CONSTRAINT instruction_proposal_feedback_fkey FOREIGN KEY (workspace_id, feedback_id)
    REFERENCES bot_feedback (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT instruction_proposal_decided_at_check CHECK (
    (state = 'pending' AND decided_at IS NULL) OR (state <> 'pending' AND decided_at IS NOT NULL)
  )
);

CREATE INDEX instruction_proposal_list_idx
  ON instruction_proposal (workspace_id, created_at ASC, id ASC);

CREATE INDEX instruction_proposal_bot_state_idx
  ON instruction_proposal (workspace_id, bot_id, state);

CREATE INDEX instruction_proposal_conversation_idx
  ON instruction_proposal (workspace_id, conversation_id, created_at ASC, id ASC);
