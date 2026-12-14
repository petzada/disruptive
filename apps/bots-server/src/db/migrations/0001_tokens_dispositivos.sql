-- 0001_tokens_dispositivos: pareamento, tickets de eventos e log de eventos (spec M2-02, issue #159).
-- Aditiva: só cria tabelas novas. Uma imagem anterior continua funcionando com elas presentes.
-- Fica depois de 0001_sessoes_dono e antes da reserva 0002 do M2-04.
-- O token de cada dispositivo continua em device.token_hash (0001_schema_inicial), só como resumo SHA-256.

-- Desafio de pareamento emitido pela sessão web do dono. O código de oito dígitos nunca é gravado: fica só o
-- HMAC-SHA256 dele, com uma chave que vive apenas na memória do processo. Reiniciar o servidor invalida os
-- desafios pendentes (vivem cinco minutos; o dono emite outro).
CREATE TABLE pairing_challenge (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  member_id uuid NOT NULL,
  -- Sessão que emitiu. Sessão revogada ou vencida não pareia; sessão apagada leva os desafios junto.
  session_id uuid NOT NULL REFERENCES web_session (id) ON DELETE CASCADE,
  code_hash bytea NOT NULL CHECK (octet_length(code_hash) = 32),
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  -- Uso único: preenchido ao parear, ao ser substituído por outro desafio ou ao vencer.
  consumed_at timestamptz,
  device_id uuid,
  CONSTRAINT pairing_challenge_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT pairing_challenge_member_fkey FOREIGN KEY (workspace_id, member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT pairing_challenge_device_fkey FOREIGN KEY (workspace_id, device_id)
    REFERENCES device (workspace_id, id) ON DELETE CASCADE
);

-- Dois desafios ativos nunca têm o mesmo código.
CREATE UNIQUE INDEX pairing_challenge_active_code_idx ON pairing_challenge (code_hash) WHERE consumed_at IS NULL;
CREATE INDEX pairing_challenge_workspace_idx ON pairing_challenge (workspace_id, expires_at);

-- Ticket de uso único para abrir o WebSocket de eventos. Só o resumo SHA-256; vale 30 s.
CREATE TABLE event_ticket (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  device_id uuid NOT NULL,
  token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CONSTRAINT event_ticket_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT event_ticket_token_hash_key UNIQUE (token_hash),
  CONSTRAINT event_ticket_device_fkey FOREIGN KEY (workspace_id, device_id)
    REFERENCES device (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX event_ticket_device_idx ON event_ticket (workspace_id, device_id);
CREATE INDEX event_ticket_expires_idx ON event_ticket (expires_at);

-- Último seq emitido por workspace. A linha é travada a cada evento, então seq cresce na ordem dos commits.
CREATE TABLE workspace_event_seq (
  workspace_id uuid PRIMARY KEY REFERENCES workspace (id) ON DELETE CASCADE,
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq BETWEEN 0 AND 9007199254740991)
);

-- Eventos duráveis da versão 1, gravados na mesma transação da alteração. Os mais antigos são podados; um
-- cursor anterior ao que restou recebe resync.required.
CREATE TABLE workspace_event (
  workspace_id uuid NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  seq bigint NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  type text NOT NULL CHECK (type ~ '^[a-z][a-z-]*(\.[a-z][a-z-]*)+$' AND char_length(type) <= 64),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_event_pkey PRIMARY KEY (workspace_id, seq),
  CONSTRAINT workspace_event_id_key UNIQUE (id)
);
