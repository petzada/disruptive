-- 0018: base de ferramentas do M4 (spec M4-01 §0018_base_ferramentas.sql, issue #282).
-- Aditiva e compatível com rollback para a imagem anterior: só alarga dois CHECK e cria duas tabelas novas,
-- que a imagem anterior simplesmente ignora.
--
-- Finalidade `connector` no Vault: segredo de integração usado só pelo próprio servidor (tokens OAuth de MCP, senha
-- de e-mail, chave do WhatsMiau). Nunca é injetado no container nem entregue à ADE: `secret.use` e o uso pela ADE
-- continuam aceitando só as finalidades antigas.
ALTER TABLE vault_secret DROP CONSTRAINT vault_secret_purpose_check;
ALTER TABLE vault_secret ADD CONSTRAINT vault_secret_purpose_check
  CHECK (purpose IN ('github_master', 'cloudflare_master', 'environment', 'oauth', 'connector'));
ALTER TABLE vault_grant DROP CONSTRAINT vault_grant_purpose_check;
ALTER TABLE vault_grant ADD CONSTRAINT vault_grant_purpose_check
  CHECK (purpose IN ('github_master', 'cloudflare_master', 'environment', 'oauth', 'connector'));

-- Versão do conjunto de regras de um bot num projeto. Some junto com o vínculo (ON DELETE CASCADE); o vínculo
-- desfeito logicamente (`bot_project.removed_at`) é conferido em cada leitura, não aqui.
CREATE TABLE bot_tool_grant_set (
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, bot_id, project_id),
  FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE
);

-- Uma regra de `tools/scopes.ts` por linha. Sem linha, nada além das permissões de git do bot é concedido; o curinga
-- `*` continua sem cobrir `NOT_IN_ALL`.
CREATE TABLE bot_tool_grant (
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  rule text NOT NULL CHECK (
    rule ~ '^(\*|(tool|deny):[a-z][a-z0-9_.-]{0,63}|deny_scope:[a-z][a-z0-9_.:-]{0,79}|deny_class:(read|scoped_write|spend|external_send|sensitive|merge|deploy|internet)|[a-z][a-z0-9_-]{0,31}:[a-z0-9_.-]{1,48})$'
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, bot_id, project_id, rule),
  FOREIGN KEY (workspace_id, bot_id, project_id)
    REFERENCES bot_tool_grant_set (workspace_id, bot_id, project_id) ON DELETE CASCADE
);
