-- 0002: referência de sessão de CLI por bot, projeto e conversa (spec M2-04, issue #164).
-- Aditiva: só cria uma tabela. Uma imagem anterior ignora a tabela, então o rollback não exige migração de volta.
-- A chave estrangeira composta para bot_project garante que o bot está no projeto, no mesmo workspace.
-- conversation_id ainda não tem chave estrangeira: a tabela de conversas chega na 0004 (#168), que a liga.
-- slot separa sessões irmãs da mesma conversa (trabalho paralelo, 0003/#167). Aqui só existe o slot 0.
-- resume_id é o id de sessão da CLI dentro do container do bot. Não é segredo e nunca carrega credencial.

CREATE TABLE bot_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  slot smallint NOT NULL DEFAULT 0 CONSTRAINT bot_session_slot_check CHECK (slot BETWEEN 0 AND 7),
  -- O cérebro que criou a sessão: outro cérebro nunca retoma a sessão de um diferente.
  brain_kind text NOT NULL CONSTRAINT bot_session_brain_kind_check CHECK (brain_kind IN ('claude', 'acp', 'api')),
  resume_id text CONSTRAINT bot_session_resume_id_check CHECK (
    resume_id IS NULL OR resume_id ~ '^[A-Za-z0-9._:-]{1,200}$'
  ),
  -- A execução que gravou o resume_id: repetir o mesmo `done` não muda nada.
  resume_run_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bot_session_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT bot_session_scope_key UNIQUE (workspace_id, bot_id, project_id, conversation_id, slot),
  CONSTRAINT bot_session_bot_project_fkey FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE
);

CREATE INDEX bot_session_conversation_idx ON bot_session (workspace_id, conversation_id);
