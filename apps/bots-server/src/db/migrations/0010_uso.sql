-- 0010_uso: registro consolidado de uso de modelos por execução (spec M2-12, issue #188).
-- Aditiva: cria apenas a tabela usage_event e seus índices. Compatível com a imagem anterior (rollback seguro).
--
-- Regras invariantes:
-- - Deduplicação por execução e quadro (UNIQUE (workspace_id, run_id, frame_id)): repetição após retomada não duplica.
-- - Preço desconhecido fica NULL em cost_amount e cost_currency (distinto de zero); quando conhecido, ambos estão presentes.
-- - Moedas distintas nunca são somadas entre si; cada linha registra sua moeda ISO 4217 em maiúsculas.
-- - Sem conteúdo de conversa, caminhos pessoais ou segredos.

CREATE TABLE usage_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id) ON DELETE RESTRICT,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  frame_id uuid NOT NULL,
  model text NOT NULL CONSTRAINT usage_event_model_check CHECK (
    char_length(btrim(model)) BETWEEN 1 AND 200
  ),
  input_tokens bigint NOT NULL CONSTRAINT usage_event_input_tokens_check CHECK (
    input_tokens BETWEEN 0 AND 9007199254740991
  ),
  output_tokens bigint NOT NULL CONSTRAINT usage_event_output_tokens_check CHECK (
    output_tokens BETWEEN 0 AND 9007199254740991
  ),
  cost_amount numeric(18, 6) CONSTRAINT usage_event_cost_amount_check CHECK (
    cost_amount IS NULL OR cost_amount >= 0
  ),
  cost_currency text CONSTRAINT usage_event_cost_currency_check CHECK (
    cost_currency IS NULL OR cost_currency ~ '^[A-Z]{3}$'
  ),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT usage_event_cost_pair_check CHECK ((cost_amount IS NULL) = (cost_currency IS NULL)),
  CONSTRAINT usage_event_run_frame_key UNIQUE (workspace_id, run_id, frame_id),
  CONSTRAINT usage_event_bot_fkey FOREIGN KEY (workspace_id, bot_id)
    REFERENCES bot (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT usage_event_project_fkey FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX usage_event_workspace_recorded_idx
  ON usage_event (workspace_id, recorded_at, id);

CREATE INDEX usage_event_workspace_bot_recorded_idx
  ON usage_event (workspace_id, bot_id, recorded_at, id);

CREATE INDEX usage_event_workspace_run_idx
  ON usage_event (workspace_id, run_id);
