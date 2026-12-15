-- 0006_auditoria: trilha de auditoria encadeada por workspace (spec M2-07, issue #173; base de M2-12).
-- Aditiva: cria apenas a tabela audit_log, índices, função/trigger de imutabilidade e revogação de privilégios
-- de escrita destrutiva. Compatível com a imagem anterior (rollback seguro).
--
-- Regras invariantes:
-- - Sequência contígua por workspace (UNIQUE (workspace_id, seq)), serializada via advisory lock transacional.
-- - Encadeamento SHA-256 sobre serialização canônica determinística + previous_hash.
-- - Sem colunas de argumentos, parâmetros, texto de mensagem ou segredos: apenas ator, ação, alvo, finalidade,
--   resultado e horário, todos com formato estruturado e validado.
-- - Imutável (append-only): trigger BEFORE UPDATE OR DELETE OR TRUNCATE recusa sempre (inclusive para o dono
--   da tabela) e REVOKE UPDATE, DELETE, TRUNCATE FROM PUBLIC.

CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id) ON DELETE RESTRICT,
  seq bigint NOT NULL CONSTRAINT audit_log_seq_check CHECK (seq BETWEEN 1 AND 9007199254740991),
  actor_type text NOT NULL CONSTRAINT audit_log_actor_type_check CHECK (
    actor_type IN ('owner', 'device', 'bot', 'system')
  ),
  actor_id text NOT NULL CONSTRAINT audit_log_actor_id_check CHECK (
    actor_id ~ '^[A-Za-z0-9._:-]{1,128}$'
  ),
  bot_id uuid,
  action text NOT NULL CONSTRAINT audit_log_action_check CHECK (
    action ~ '^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$' AND char_length(action) <= 64
  ),
  target text NOT NULL CONSTRAINT audit_log_target_check CHECK (
    target ~ '^[a-z][a-z0-9_-]{0,31}(:[A-Za-z0-9._-]{1,120})?$'
  ),
  purpose text NOT NULL CONSTRAINT audit_log_purpose_check CHECK (
    purpose ~ '^[a-z][a-z0-9_.-]{0,63}$'
  ),
  result text NOT NULL CONSTRAINT audit_log_result_check CHECK (
    result IN ('allowed', 'denied', 'succeeded', 'failed', 'blocked')
  ),
  previous_hash text NOT NULL CONSTRAINT audit_log_previous_hash_check CHECK (
    previous_hash ~ '^[0-9a-f]{64}$'
  ),
  hash text NOT NULL CONSTRAINT audit_log_hash_check CHECK (
    hash ~ '^[0-9a-f]{64}$'
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_log_workspace_seq_key UNIQUE (workspace_id, seq)
);

CREATE INDEX audit_log_workspace_created_idx
  ON audit_log (workspace_id, created_at, seq);

CREATE INDEX audit_log_workspace_bot_idx
  ON audit_log (workspace_id, bot_id, seq)
  WHERE bot_id IS NOT NULL;

CREATE INDEX audit_log_workspace_actor_idx
  ON audit_log (workspace_id, actor_id, seq);

CREATE INDEX audit_log_workspace_action_idx
  ON audit_log (workspace_id, action, seq);

CREATE INDEX audit_log_workspace_result_idx
  ON audit_log (workspace_id, result, seq);

CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is forbidden', TG_OP
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER audit_log_immutable_trg
  BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT
  EXECUTE FUNCTION audit_log_immutable();

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_log FROM PUBLIC;
