-- 0022: browser do bot, sessões com fila global de Chromes e histórico de assumir e devolver (spec M4-05, issue #295).
--
-- Aditiva e compatível com rollback para a imagem anterior: só cria tabelas novas, que a imagem anterior não lê.
-- O perfil do Chrome (cookies e logins) fica no volume do bot, fora do banco e do backup (ADR 0008).
-- A entrada do dono (teclas, cliques e texto) nunca é gravada: nenhuma coluna aqui a recebe.

CREATE TABLE browser_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  -- Projeto do turno que abriu (ou que usa agora) a sessão.
  project_id uuid NOT NULL,
  -- Turno que usa o browser agora; nulo quando ocioso.
  run_id uuid,
  state text NOT NULL CONSTRAINT browser_session_state_check CHECK (
    state IN ('queued', 'starting', 'active', 'idle', 'taken', 'closed', 'failed')
  ),
  holder text NOT NULL DEFAULT 'bot' CONSTRAINT browser_session_holder_check CHECK (holder IN ('bot', 'owner')),
  taken_by_device_id uuid,
  -- Só o host da página atual, para o card.
  current_host text CONSTRAINT browser_session_host_check CHECK (current_host ~ '^[a-z0-9.:\[\]-]{1,253}$'),
  queued_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  last_activity_at timestamptz,
  closed_at timestamptz,
  close_reason text CONSTRAINT browser_session_close_reason_check CHECK (
    close_reason IS NULL OR close_reason IN ('idle', 'owner', 'run_end', 'error', 'capacity', 'profile_cleared')
  ),
  version integer NOT NULL DEFAULT 1 CONSTRAINT browser_session_version_check CHECK (version >= 1),
  CONSTRAINT browser_session_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT browser_session_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE,
  -- O dono no controle é sempre `taken`, com o dispositivo que assumiu; o bot no controle nunca tem dispositivo.
  CONSTRAINT browser_session_taken_check CHECK (
    (state = 'taken') = (holder = 'owner') AND (holder = 'owner') = (taken_by_device_id IS NOT NULL)
  ),
  -- Encerrada tem horário e motivo; aberta ou na fila, nenhum dos dois.
  CONSTRAINT browser_session_closed_check CHECK (
    (state IN ('closed', 'failed')) = (closed_at IS NOT NULL) AND (closed_at IS NULL) = (close_reason IS NULL)
  )
);

-- Um Chrome por bot: o perfil é um só.
CREATE UNIQUE INDEX browser_session_bot_open_idx
  ON browser_session (workspace_id, bot_id) WHERE state NOT IN ('closed', 'failed');
-- Fila global, por ordem de chegada.
CREATE INDEX browser_session_queue_idx ON browser_session (workspace_id, queued_at) WHERE state = 'queued';
CREATE INDEX browser_session_queue_order_idx ON browser_session (queued_at, id) WHERE state = 'queued';
CREATE INDEX browser_session_run_idx ON browser_session (run_id) WHERE run_id IS NOT NULL;

CREATE TABLE browser_handoff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT browser_handoff_kind_check CHECK (kind IN ('take', 'return')),
  device_id uuid NOT NULL,
  -- Nota do dono ao devolver (entra na DM como mensagem dele). Nunca guarda o que ele digitou no browser.
  note text CONSTRAINT browser_handoff_note_check CHECK (note IS NULL OR char_length(note) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT browser_handoff_note_kind_check CHECK (kind = 'return' OR note IS NULL),
  CONSTRAINT browser_handoff_session_fkey FOREIGN KEY (workspace_id, session_id)
    REFERENCES browser_session (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX browser_handoff_session_idx ON browser_handoff (workspace_id, session_id, created_at);
