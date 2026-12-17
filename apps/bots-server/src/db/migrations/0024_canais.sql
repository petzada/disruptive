-- 0024: canais com vários bots, membros, autor bot das mensagens e decisões de roteamento (spec M4-07, issue #301).
--
-- Aditiva e compatível com rollback para a imagem anterior: só relaxa restrições de `conversation` (kind alargado,
-- `bot_id` anulável), adiciona colunas anuláveis e cria tabelas novas.
--
-- Rollback com linhas de canal presentes (`kind = 'channel'`, `bot_id` nulo): a imagem anterior ignora essas conversas,
-- porque todas as consultas de DM dela filtram por `bot_id` ou fazem JOIN com `bot`/`bot_project` por `bot_id`, que com
-- nulo não casa (ver `docs/specs/m4/07-roteador-canais.md` e a PR da #301). A FK composta para `bot_project` continua
-- e, com `bot_id` nulo, não se aplica (`MATCH SIMPLE`). O único de DM continua valendo, porque nulos são distintos.

ALTER TABLE conversation DROP CONSTRAINT conversation_kind_check;
ALTER TABLE conversation
  ADD CONSTRAINT conversation_kind_check CHECK (kind IN ('dm', 'channel'));
ALTER TABLE conversation ALTER COLUMN bot_id DROP NOT NULL;
ALTER TABLE conversation ADD COLUMN channel_id uuid;
ALTER TABLE conversation
  ADD CONSTRAINT conversation_kind_shape_check CHECK (
    (kind = 'dm' AND bot_id IS NOT NULL AND channel_id IS NULL)
    OR (kind = 'channel' AND bot_id IS NULL AND channel_id IS NOT NULL)
  );
-- A conversa de canal pertence a um projeto do mesmo workspace (a DM já garante isso pela FK de bot_project).
ALTER TABLE conversation
  ADD CONSTRAINT conversation_project_fkey FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id) ON DELETE CASCADE;
CREATE UNIQUE INDEX conversation_channel_key ON conversation (workspace_id, channel_id) WHERE channel_id IS NOT NULL;

-- Quem escreveu, quando `role = 'bot'` num canal. Nas DMs o autor é o bot da conversa e fica nulo.
ALTER TABLE message ADD COLUMN author_bot_id uuid;

CREATE TABLE channel (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  name text NOT NULL CONSTRAINT channel_name_check CHECK (
    char_length(btrim(name)) BETWEEN 1 AND 60 AND name !~ '[[:cntrl:]]'
  ),
  topic text NOT NULL DEFAULT '' CONSTRAINT channel_topic_check CHECK (char_length(topic) <= 300),
  -- Freio de trocas: mensagens seguidas de bots sem mensagem do dono. Ao chegar a 6, o canal pausa.
  paused_at timestamptz,
  bot_streak smallint NOT NULL DEFAULT 0 CONSTRAINT channel_bot_streak_check CHECK (bot_streak BETWEEN 0 AND 1000),
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1 CONSTRAINT channel_version_check CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT channel_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT channel_workspace_id_project_key UNIQUE (workspace_id, id, project_id),
  CONSTRAINT channel_conversation_key UNIQUE (workspace_id, conversation_id),
  CONSTRAINT channel_project_fkey FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT channel_conversation_fkey FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES conversation (workspace_id, id) ON DELETE CASCADE
);

-- Nome único entre os canais ativos do projeto, sem diferenciar maiúsculas; arquivar libera o nome.
CREATE UNIQUE INDEX channel_project_name_active_idx
  ON channel (workspace_id, project_id, lower(btrim(name))) WHERE archived_at IS NULL;
CREATE INDEX channel_project_order_idx ON channel (workspace_id, project_id, created_at, id);

-- A conversa de canal e o canal nascem na mesma transação; a FK é conferida no commit.
ALTER TABLE conversation
  ADD CONSTRAINT conversation_channel_fkey FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE channel_member (
  workspace_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  reads_all boolean NOT NULL DEFAULT false,
  added_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  CONSTRAINT channel_member_pkey PRIMARY KEY (workspace_id, channel_id, bot_id),
  -- O projeto do membro é o do canal, e o bot precisa estar vinculado a esse projeto.
  CONSTRAINT channel_member_channel_fkey FOREIGN KEY (workspace_id, channel_id, project_id)
    REFERENCES channel (workspace_id, id, project_id) ON DELETE CASCADE,
  CONSTRAINT channel_member_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE
);

CREATE INDEX channel_member_bot_idx ON channel_member (workspace_id, bot_id) WHERE removed_at IS NULL;

-- Por que cada bot foi chamado. Nesta issue: `mention` (menção explícita) e `rules` (regras sem modelo).
-- `jev` e `haiku` chegam com o roteador da #302.
CREATE TABLE router_decision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid NOT NULL,
  strategy text NOT NULL CONSTRAINT router_decision_strategy_check CHECK (
    strategy IN ('mention', 'jev', 'haiku', 'rules')
  ),
  bot_ids uuid[] NOT NULL CONSTRAINT router_decision_bot_ids_check CHECK (cardinality(bot_ids) <= 4),
  latency_ms integer CONSTRAINT router_decision_latency_check CHECK (latency_ms IS NULL OR latency_ms >= 0),
  input_tokens integer CONSTRAINT router_decision_input_tokens_check CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens integer CONSTRAINT router_decision_output_tokens_check CHECK (
    output_tokens IS NULL OR output_tokens >= 0
  ),
  error_code text CONSTRAINT router_decision_error_code_check CHECK (
    error_code IS NULL OR error_code ~ '^[a-z][a-z0-9_]{0,63}$'
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT router_decision_message_key UNIQUE (workspace_id, message_id),
  CONSTRAINT router_decision_channel_fkey FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT router_decision_message_fkey FOREIGN KEY (workspace_id, conversation_id, message_id)
    REFERENCES message (workspace_id, conversation_id, id) ON DELETE CASCADE
);
