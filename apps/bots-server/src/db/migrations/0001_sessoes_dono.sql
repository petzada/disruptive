-- 0001_sessoes_dono: credencial do dono e sessões web (spec M2-02, issue #158).
-- Aditiva: só cria tabelas novas. Uma imagem anterior continua funcionando com elas presentes.
-- Fica entre 0001_schema_inicial e a reserva 0002 do M2-04.

-- Hash Argon2id da senha do dono, no formato PHC ($argon2id$...). A senha nunca é gravada.
CREATE TABLE member_credential (
  workspace_id uuid NOT NULL,
  member_id uuid NOT NULL,
  password_hash text NOT NULL CONSTRAINT member_credential_hash_check CHECK (
    (password_hash LIKE '$argon2id$%' AND char_length(password_hash) <= 512) IS TRUE
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT member_credential_pkey PRIMARY KEY (workspace_id, member_id),
  CONSTRAINT member_credential_member_fkey FOREIGN KEY (workspace_id, member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE
);

-- Sessão web do dono. O cookie leva um token aleatório opaco; aqui fica só o resumo SHA-256.
CREATE TABLE web_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  member_id uuid NOT NULL,
  token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT web_session_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT web_session_token_hash_key UNIQUE (token_hash),
  CONSTRAINT web_session_member_fkey FOREIGN KEY (workspace_id, member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX web_session_member_idx ON web_session (workspace_id, member_id);
CREATE INDEX web_session_expires_idx ON web_session (expires_at);
