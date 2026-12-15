-- M2-04 (#167). A posição independe do relógio. Após o término ficam só as
-- chaves de deduplicação e correlação, sem o texto nem o prefixo.
CREATE TABLE bot_turn (
  position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  run_id uuid NOT NULL UNIQUE,
  message_id uuid NOT NULL,
  slot smallint NOT NULL CHECK (slot BETWEEN 0 AND 7),
  session_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed','interrupted','lost')),
  payload jsonb,
  CONSTRAINT bot_turn_message_key UNIQUE (workspace_id, bot_id, project_id, conversation_id, message_id),
  CONSTRAINT bot_turn_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE,
  CONSTRAINT bot_turn_session_fkey FOREIGN KEY (workspace_id, session_id)
    REFERENCES bot_session (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX bot_turn_queue_idx ON bot_turn (workspace_id, bot_id, project_id, conversation_id, position)
  WHERE state = 'queued';
CREATE UNIQUE INDEX bot_turn_busy_idx ON bot_turn (session_id) WHERE state = 'running';
