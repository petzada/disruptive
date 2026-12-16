-- 0025: skills dos bots (spec M4-08 §Modelo de dados, issue #304).
-- Aditiva e compatível com rollback para a imagem anterior: só cria tabelas, funções e gatilhos novos, que a imagem
-- anterior simplesmente ignora.
--
-- O conteúdo de uma skill (`SKILL.md` e arquivos de apoio) é dado, nunca instrução executável para o servidor:
-- arquivos de script ficam guardados como texto e nada aqui os executa. Campos como `allowed-tools` no frontmatter são
-- guardados e exibidos, e a política de ferramentas os ignora.

CREATE TABLE skill (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  name text NOT NULL CONSTRAINT skill_name_check CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  description text NOT NULL CONSTRAINT skill_description_check CHECK (
    char_length(btrim(description)) BETWEEN 1 AND 1024
  ),
  source_kind text NOT NULL CONSTRAINT skill_source_kind_check CHECK (source_kind IN ('editor', 'zip', 'github')),
  source_ref text CONSTRAINT skill_source_ref_check CHECK (source_ref IS NULL OR char_length(source_ref) <= 512),
  current_version_id uuid,
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1 CONSTRAINT skill_version_check CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT skill_workspace_id_id_key UNIQUE (workspace_id, id)
);

-- Nome único entre as skills ativas do workspace; arquivar libera o nome.
CREATE UNIQUE INDEX skill_workspace_name_active_idx ON skill (workspace_id, name) WHERE archived_at IS NULL;

CREATE TABLE skill_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  skill_id uuid NOT NULL,
  number integer NOT NULL CONSTRAINT skill_version_number_check CHECK (number >= 1),
  state text NOT NULL DEFAULT 'staged' CONSTRAINT skill_version_state_check CHECK (
    state IN ('staged', 'published', 'discarded')
  ),
  frontmatter jsonb NOT NULL CONSTRAINT skill_version_frontmatter_check CHECK (jsonb_typeof(frontmatter) = 'object'),
  body text NOT NULL CONSTRAINT skill_version_body_check CHECK (char_length(body) BETWEEN 1 AND 200000),
  sha256 bytea NOT NULL CONSTRAINT skill_version_sha256_check CHECK (octet_length(sha256) = 32),
  file_count integer NOT NULL CONSTRAINT skill_version_file_count_check CHECK (file_count BETWEEN 1 AND 200),
  total_bytes integer NOT NULL CONSTRAINT skill_version_total_bytes_check CHECK (
    total_bytes BETWEEN 1 AND 5242880
  ),
  note text CONSTRAINT skill_version_note_check CHECK (note IS NULL OR char_length(note) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT skill_version_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT skill_version_workspace_skill_id_key UNIQUE (workspace_id, skill_id, id),
  CONSTRAINT skill_version_workspace_skill_number_key UNIQUE (workspace_id, skill_id, number),
  CONSTRAINT skill_version_skill_fkey FOREIGN KEY (workspace_id, skill_id)
    REFERENCES skill (workspace_id, id) ON DELETE CASCADE
);

-- A versão atual pertence à própria skill (nula só enquanto a skill não tem versão publicada).
ALTER TABLE skill ADD CONSTRAINT skill_current_version_fkey FOREIGN KEY (workspace_id, id, current_version_id)
  REFERENCES skill_version (workspace_id, skill_id, id);

CREATE TABLE skill_file (
  workspace_id uuid NOT NULL,
  version_id uuid NOT NULL,
  path text NOT NULL CONSTRAINT skill_file_path_check CHECK (
    path ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$' AND char_length(path) <= 255
  ),
  mime text NOT NULL CONSTRAINT skill_file_mime_check CHECK (char_length(mime) BETWEEN 1 AND 100),
  content bytea NOT NULL CONSTRAINT skill_file_content_check CHECK (octet_length(content) <= 1048576),
  sha256 bytea NOT NULL CONSTRAINT skill_file_sha256_check CHECK (octet_length(sha256) = 32),
  PRIMARY KEY (workspace_id, version_id, path),
  CONSTRAINT skill_file_version_fkey FOREIGN KEY (workspace_id, version_id)
    REFERENCES skill_version (workspace_id, id) ON DELETE CASCADE
);

-- Skills ligadas a um bot: globais do bot (docs/07 §F2). `pinned_version_id` nulo segue a versão atual.
CREATE TABLE bot_skill (
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  skill_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  pinned_version_id uuid,
  version integer NOT NULL DEFAULT 1 CONSTRAINT bot_skill_version_check CHECK (version >= 1),
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, bot_id, skill_id),
  CONSTRAINT bot_skill_bot_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES bot (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT bot_skill_skill_fkey FOREIGN KEY (workspace_id, skill_id)
    REFERENCES skill (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT bot_skill_pinned_version_fkey FOREIGN KEY (workspace_id, skill_id, pinned_version_id)
    REFERENCES skill_version (workspace_id, skill_id, id)
);

CREATE INDEX bot_skill_skill_idx ON bot_skill (workspace_id, skill_id);

-- Versão publicada ou descartada é imutável: só `state` muda, e só a partir de `staged`. Apagar uma versão que não
-- está em `staged` só acontece em cascata, quando a própria skill some.
CREATE OR REPLACE FUNCTION skill_version_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW.workspace_id, NEW.skill_id, NEW.number, NEW.frontmatter, NEW.body, NEW.sha256, NEW.file_count,
        NEW.total_bytes, NEW.note, NEW.created_at)
       IS DISTINCT FROM
       (OLD.id, OLD.workspace_id, OLD.skill_id, OLD.number, OLD.frontmatter, OLD.body, OLD.sha256, OLD.file_count,
        OLD.total_bytes, OLD.note, OLD.created_at)
       OR (OLD.state <> 'staged' AND NEW.state IS DISTINCT FROM OLD.state) THEN
      RAISE EXCEPTION 'skill_version % is immutable', OLD.state USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state <> 'staged'
     AND EXISTS (SELECT 1 FROM skill WHERE workspace_id = OLD.workspace_id AND id = OLD.skill_id) THEN
    RAISE EXCEPTION 'skill_version % is immutable', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$$;

CREATE TRIGGER skill_version_guard_trg
  BEFORE UPDATE OR DELETE ON skill_version
  FOR EACH ROW
  EXECUTE FUNCTION skill_version_guard();

-- Arquivos entram só enquanto a versão está em `staged` e nunca mudam depois. Apagar só em cascata (versão em
-- `staged` descartada pela limpeza, ou a skill inteira).
CREATE OR REPLACE FUNCTION skill_file_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  version_state text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'skill_file is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT state INTO version_state FROM skill_version WHERE workspace_id = NEW.workspace_id AND id = NEW.version_id;
    IF version_state IS DISTINCT FROM 'staged' THEN
      RAISE EXCEPTION 'skill_file only enters a staged version' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT state INTO version_state FROM skill_version WHERE workspace_id = OLD.workspace_id AND id = OLD.version_id;
  IF version_state IS NOT NULL AND version_state <> 'staged' THEN
    RAISE EXCEPTION 'skill_file of a % version is immutable', version_state USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$$;

CREATE TRIGGER skill_file_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON skill_file
  FOR EACH ROW
  EXECUTE FUNCTION skill_file_guard();
