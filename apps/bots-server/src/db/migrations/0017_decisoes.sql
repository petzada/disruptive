-- A chamada do turno identifica reentregas. Rascunhos também preservam a origem externa.
CREATE TABLE memory_proposal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  run_id uuid,
  call_id text,
  call_hash bytea,
  external boolean NOT NULL DEFAULT false,
  scope text NOT NULL CHECK (scope IN ('global', 'project') AND (NOT external OR scope = 'project')),
  proposed_content text NOT NULL CHECK (char_length(btrim(proposed_content)) BETWEEN 1 AND 8000),
  reason text NOT NULL DEFAULT '' CHECK (char_length(reason) <= 500),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'rejected')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK ((state = 'pending') = (decided_at IS NULL)),
  UNIQUE (workspace_id, run_id, call_id),
  FOREIGN KEY (workspace_id, bot_id, project_id) REFERENCES bot_project(workspace_id, bot_id, project_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversation(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX memory_proposal_pending_idx ON memory_proposal(workspace_id, created_at DESC, id DESC)
  WHERE state = 'pending';

CREATE TABLE decision_draft (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  run_id uuid,
  call_id text,
  call_hash bytea,
  external boolean NOT NULL DEFAULT false,
  channel_kind text NOT NULL CHECK (channel_kind IN ('note', 'github_comment', 'email', 'whatsapp')),
  target text NOT NULL CHECK (char_length(btrim(target)) BETWEEN 1 AND 256),
  subject text CHECK (char_length(subject) <= 256),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 16000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'discarded', 'expired')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK ((state = 'pending') = (decided_at IS NULL)),
  UNIQUE (workspace_id, run_id, call_id),
  FOREIGN KEY (workspace_id, bot_id, project_id) REFERENCES bot_project(workspace_id, bot_id, project_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversation(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX decision_draft_pending_idx ON decision_draft(workspace_id, created_at DESC, id DESC)
  WHERE state = 'pending';

-- O contador independe dos filtros e do cursor. A mesma consulta serve ao feed e aos eventos.
CREATE FUNCTION decision_counts(ws uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN (SELECT jsonb_build_object('pending', count(*), 'byKind', jsonb_build_object(
    'approval', count(*) FILTER (WHERE kind = 'approval'),
    'key_request', count(*) FILTER (WHERE kind = 'key_request'),
    'instruction_proposal', count(*) FILTER (WHERE kind = 'instruction_proposal'),
    'routine_proposal', count(*) FILTER (WHERE kind = 'routine_proposal'),
    'memory_proposal', count(*) FILTER (WHERE kind = 'memory_proposal'),
    'draft', count(*) FILTER (WHERE kind = 'draft')
  ))
  FROM (
    SELECT 'approval' AS kind, bot_id, project_id FROM tool_approval WHERE workspace_id=ws AND state='pending'
    UNION ALL SELECT 'key_request', bot_id, project_id FROM key_request WHERE workspace_id=ws AND state='pending'
    UNION ALL SELECT 'instruction_proposal', bot_id, project_id FROM instruction_proposal WHERE workspace_id=ws AND state='pending'
    UNION ALL SELECT 'routine_proposal', bot_id, project_id FROM routine_proposal WHERE workspace_id=ws AND state='pending'
    UNION ALL SELECT 'memory_proposal', bot_id, project_id FROM memory_proposal WHERE workspace_id=ws AND state='pending'
    UNION ALL SELECT 'draft', bot_id, project_id FROM decision_draft WHERE workspace_id=ws AND state='pending'
  ) pending JOIN bot_project bp USING (bot_id, project_id)
  WHERE bp.workspace_id=ws AND bp.removed_at IS NULL);
END
$$;

-- Todos os produtores, inclusive expiração e cancelamento, usam a sequência durável de events/log.ts.
CREATE FUNCTION emit_decision_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE event_seq bigint;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.state = OLD.state THEN RETURN NEW; END IF;
  INSERT INTO workspace_event_seq(workspace_id, last_seq) VALUES (NEW.workspace_id, 1)
    ON CONFLICT (workspace_id) DO UPDATE SET last_seq = workspace_event_seq.last_seq + 1
    RETURNING last_seq INTO event_seq;
  INSERT INTO workspace_event(workspace_id, seq, type, data)
    VALUES (NEW.workspace_id, event_seq, 'decision.changed', jsonb_build_object(
      'kind', TG_ARGV[0], 'id', NEW.id, 'state', NEW.state,
      'pendingCount', decision_counts(NEW.workspace_id)->'pending'));
  IF event_seq > 10000 THEN
    DELETE FROM workspace_event WHERE workspace_id=NEW.workspace_id AND seq <= event_seq - 10000;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER approval_changed AFTER INSERT OR UPDATE OF state ON tool_approval
  FOR EACH ROW EXECUTE FUNCTION emit_decision_changed('approval');
CREATE TRIGGER key_request_changed AFTER INSERT OR UPDATE OF state ON key_request
  FOR EACH ROW EXECUTE FUNCTION emit_decision_changed('key_request');
-- A migração de aprendizado pode estar ausente numa instalação parcial.
DO $$ BEGIN
  IF to_regclass('instruction_proposal') IS NOT NULL THEN
    CREATE TRIGGER instruction_proposal_changed AFTER INSERT OR UPDATE OF state ON instruction_proposal
      FOR EACH ROW EXECUTE FUNCTION emit_decision_changed('instruction_proposal');
  END IF;
END $$;
CREATE TRIGGER routine_proposal_changed AFTER INSERT OR UPDATE OF state ON routine_proposal
  FOR EACH ROW EXECUTE FUNCTION emit_decision_changed('routine_proposal');
CREATE TRIGGER memory_proposal_changed AFTER INSERT OR UPDATE OF state ON memory_proposal
  FOR EACH ROW EXECUTE FUNCTION emit_decision_changed('memory_proposal');
CREATE TRIGGER draft_changed AFTER INSERT OR UPDATE OF state ON decision_draft
  FOR EACH ROW EXECUTE FUNCTION emit_decision_changed('draft');
