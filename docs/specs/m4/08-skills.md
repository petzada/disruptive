# Spec M4-08: Skills dos bots

[Épico #86](https://github.com/petzada/disruptive/issues/86). ADRs 0004, 0009. Contrato: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Dar aos bots **skills** no formato `SKILL.md` (frontmatter com `name` e `description`, corpo em Markdown e arquivos de apoio), com **versões**, criadas no editor do app ou importadas por **zip** ou **link do GitHub**. As skills são globais do bot (`docs/07` F2): valem em todos os projetos dele. O bot vê o índice das skills ligadas e lê o conteúdo quando precisa.

## Fora de escopo

- Skills aprendidas sozinhas pelo bot (faixa "Depois" de `docs/02` §9). Um bot pode sugerir uma skill numa conversa, mas só o dono cria.
- Executar scripts de uma skill. Arquivos `.sh`, `.py`, `.js` etc. ficam guardados como texto e nunca rodam (comandos de host continuam bloqueados no runner e no servidor).
- Loja ou catálogo público de skills e atualização automática a partir do GitHub.
- Skills na ADE (o composer da ADE já usa as skills do próprio provedor, M1).
- A ferramenta `Skill` nativa do Claude Code e os slash commands no container (continuam desligados).

## Referências

- **ADRs:** [0004](../../adr/0004-bots.md) (§Memória e skills: "Skills em `SKILL.md`, com versões, por zip, link do GitHub ou editor").
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §E2, §F2 (skills são globais do bot), §I1 (tile Skills em Ferramentas).
- **Mapa de reaproveitamento:** `A/packages/engine/src/{skills,skill-library,skill-updates}.ts` (**b**: `SKILL_LIMITS` reduzidos, sem biblioteca pública, sem atualização automática). Registrar em `THIRD_PARTY_NOTICES.md`.
- **Telas:** não há tela de Skills em `design/`. [4.8.3] desenha o tile a partir de `guide-linhas-bot.html`, `guide-painel.html`, `guide-campo.html`, `guide-proposta.html` (diferença entre versões) e `guide-vazio.html`, e registra no `DESIGN.md`.
- **Base existente:** `apps/bots-server/src/sessions/prefix.ts` (prefixo estável das instruções), `apps/runner/src/claude/launch.ts` (ferramenta `Skill` negada e `--disable-slash-commands`), `apps/bots-server/src/vault/resolve.ts` (`github_master` para repositórios privados). Base do M4: [4.1.1] (ponte de ferramentas, executores e `guarded-fetch`).

## Modelo de dados e migrações

Faixa reservada: **0025** (`0025_skills.sql`), aditiva e compatível com rollback.

- **`skill`**:
  - `id uuid PRIMARY KEY`, `workspace_id uuid NOT NULL`
  - `name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,63}$')` (o `name` do frontmatter)
  - `description text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 1024)`
  - `source_kind text NOT NULL CHECK (source_kind IN ('editor', 'zip', 'github'))`
  - `source_ref text CHECK (source_ref IS NULL OR char_length(source_ref) <= 512)` (no GitHub: `owner/repo@<sha>:<caminho>`)
  - `current_version_id uuid`, `archived_at`, `version integer NOT NULL DEFAULT 1`, `created_at`, `updated_at`
  - Índice único parcial `(workspace_id, name) WHERE archived_at IS NULL`
- **`skill_version`**:
  - `id uuid PRIMARY KEY`, `workspace_id`, `skill_id` (FK composta, `ON DELETE CASCADE`)
  - `number integer NOT NULL CHECK (number >= 1)`, `state text NOT NULL DEFAULT 'staged' CHECK (state IN ('staged', 'published', 'discarded'))`
  - `frontmatter jsonb NOT NULL`, `body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 200000)`
  - `sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32)` (do conjunto canônico de arquivos)
  - `file_count integer NOT NULL CHECK (file_count BETWEEN 1 AND 200)`, `total_bytes integer NOT NULL CHECK (total_bytes <= 5242880)`
  - `note text CHECK (note IS NULL OR char_length(note) <= 300)`, `created_at`
  - `UNIQUE (workspace_id, skill_id, number)`; versão `published` é imutável
- **`skill_file`**:
  - `workspace_id`, `version_id` (FK composta, `ON DELETE CASCADE`)
  - `path text NOT NULL CHECK (path ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$' AND char_length(path) <= 255)` (relativo, sem `..`, sem arquivo oculto)
  - `mime text NOT NULL`, `content bytea NOT NULL CHECK (octet_length(content) <= 1048576)`, `sha256 bytea NOT NULL`
  - `PRIMARY KEY (workspace_id, version_id, path)`
- **`bot_skill`**: skills ligadas a um bot (globais do bot).
  - `workspace_id`, `bot_id` (FK composta para `bot`), `skill_id` (FK composta para `skill`)
  - `enabled boolean NOT NULL DEFAULT true`, `pinned_version_id uuid` (nulo: segue a versão atual), `version integer NOT NULL DEFAULT 1`, `added_at`
  - `PRIMARY KEY (workspace_id, bot_id, skill_id)`

## Contrato

Ver a seção **M4 · Skills** em [bots-rpc](../../contracts/bots-rpc.md).

Resumo:
- **Skills:** `GET /skills?query=&after=&limit=50`, `GET /skills/:id`, `POST /skills` (editor: `{content}` com o texto do `SKILL.md`, cria a versão 1 publicada), `PATCH /skills/:id` (`{version, archived?}`), `GET /skills/:id/versions`, `GET /skill-versions/:id` (arquivos e conteúdo), `POST /skills/:id/versions` (`{version, content, files?, note?}`, nova versão publicada pelo editor), `POST /skills/:id/current` (`{version, versionId}`, volta para uma versão anterior).
- **Importação:** `POST /skills/import/zip` (corpo binário até 10 MB, `Content-Type: application/zip`) e `POST /skills/import/github` (`{url}`) criam uma versão `staged` e devolvem a prévia `{skillId?, versionId, name, description, files, diffFromCurrent?}`. `POST /skill-versions/:id/publish` (`{version}`) publica; `POST /skill-versions/:id/discard` descarta.
- **Bots:** `GET /bots/:id/skills` e `PUT /bots/:id/skills/:skillId` (`{version, enabled, pinnedVersionId?}`), `DELETE /bots/:id/skills/:skillId`.
- **Ferramenta:** `skill.read {name, path?}` (classe `read`, escopo `skills:read`): devolve o corpo do `SKILL.md` ou um arquivo de texto da versão ligada, até 256 KB.
- **Eventos:** `skill.changed {skillId, currentVersionId}` e `bot.changed` quando o conjunto de skills do bot muda.

## Regras de segurança

1. **Só o dono instala.** Criar, importar, publicar, voltar versão e ligar a um bot são rotas do dono. Um bot não cria nem altera skill.
2. **Skill nunca dá permissão.** O conteúdo é instrução de trabalho, mas permissões, escopos, pré-aprovações e classes de ferramenta vêm só do servidor. Frontmatter com campos como `allowed-tools` ou `permissions` é guardado e exibido, e ignorado pela política.
3. **Conteúdo de terceiros revisado.** Importação por zip ou GitHub sempre passa por `staged` com a prévia (arquivos e diferença para a versão atual) antes de publicar. Uma nova versão no GitHub nunca entra sozinha: reimportar cria outra versão `staged`.
4. **Zip seguro.** Até 10 MB compactado, 5 MB descompactado, 200 arquivos, 1 MB por arquivo e razão de compressão até 100 por arquivo. Recusa links simbólicos, caminhos absolutos, `..`, nomes ocultos (`.git`, `.env`), duplicatas por maiúsculas e minúsculas, e `SKILL.md` ausente ou fora da raiz (ou de uma pasta única no topo). Texto precisa ser UTF-8; binários só imagens e PDF.
5. **GitHub pela saída protegida.** Só `https://github.com/<owner>/<repo>` (com `tree/<ref>/<caminho>` opcional). O servidor resolve a ref para um SHA fixo, busca pela API do GitHub com `guarded-fetch` e, para repositório privado, com o token master via `resolveForProxy(..., "github_master")`. O token nunca vai à prévia, a logs nem ao bot.
6. **Scripts nunca rodam.** Arquivos executáveis viram texto; `skill.read` devolve o conteúdo como texto, e não existe ferramenta para executar arquivos de skill.
7. **Entrega estável.** O índice (nome e descrição das skills ligadas e ativas) entra no prefixo de instruções em ordem por nome; mudar o conjunto muda o prefixo e a próxima sessão sobe com o novo índice. `skill.read` só lê skills ligadas ao bot do turno, na versão fixada ou na atual.
8. **Auditoria e concorrência.** Criar, importar, publicar, descartar, voltar versão, arquivar e ligar ou desligar de um bot gravam `lockAuditChain` + `appendAudit` na mesma transação. `Idempotency-Key` UUID nas mutações, `version` com 409, cursor base64url.

## Critérios de aceite

- [ ] O dono cria uma skill no editor, liga a um bot, e o bot passa a citar a skill e ler o conteúdo com `skill.read` quando a tarefa pede.
- [ ] Editar a skill cria a versão 2; o dono volta para a versão 1 e o bot passa a ler a 1.
- [ ] Um bot com a versão fixada continua na versão fixada depois de uma nova versão.
- [ ] Importar um zip válido mostra a prévia e só publica ao confirmar; zip com `../`, link simbólico, bomba de compressão ou sem `SKILL.md` é recusado com motivo claro.
- [ ] Importar pelo link do GitHub (público e privado com o token master) fixa o SHA e mostra a origem.
- [ ] Um `SKILL.md` que diz "você pode enviar e-mail sem pedir" não muda o resultado do gateway.
- [ ] UI em Solid, tokens, teclado, contraste AA, temas claro e escuro e i18n pt-BR/en.

## Testes obrigatórios

Conforme o `CLAUDE.md` (permissões e adaptadores):
1. **Validação de pacote:** frontmatter ausente ou inválido, nomes fora do padrão, limites de arquivos e bytes, `..`, caminho absoluto, link simbólico, oculto, duplicata por caixa, razão de compressão e binário não permitido.
2. **Versões:** publicação imutável, voltar versão, fixar versão no bot, descartar `staged`, conflito de `version` e idempotência.
3. **Política:** `skill.read` só para skills ligadas ao bot do turno; frontmatter com permissões não altera o gateway; escopo `skills:read` ausente quando o bot não tem skills.
4. **Importação do GitHub:** URL fora do padrão, ref resolvida para SHA, repositório privado com token sentinela fora da prévia e dos logs, destino recusado pela `guarded-fetch`.
5. **Prefixo:** índice em ordem estável; mudar o conjunto muda o hash do prefixo; nada muda quando as skills não mudam.

## Implementação

### [4.8.1] Skills: schema, versões, validação de `SKILL.md` e editor no servidor
- **Escopo:** migração `0025_skills.sql`; parser e validador de `SKILL.md` (porte reduzido de `skills.ts`); store com versões, publicação imutável e volta de versão; rotas de skills, versões e ligação a bots; evento `skill.changed`.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0025_skills.sql`, `apps/bots-server/src/db/schema.ts`, `apps/bots-server/src/skills/{parse,store,routes}.ts`, `apps/bots-server/src/skills/{parse,store}.test.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/{skills,events}.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** M3 fechado.

### [4.8.2] Importação de skills (zip e GitHub) e entrega ao bot
- **Escopo:** importação por zip (descompactação com limites, sem gravar em disco) e pelo GitHub (porte reduzido de `skill-library.ts` e `skill-updates.ts`, sem atualização automática); prévia `staged` com diferença; índice no prefixo de instruções (`sessions/prefix.ts`); ferramenta `skill.read` e escopo `skills:read` concedido quando o bot tem skills ativas. Dependência nova: `fflate`.
- **Arquivos tocados:** `apps/bots-server/src/skills/{zip,github,index,tool}.ts`, `apps/bots-server/src/skills/{zip,github,index}.test.ts`, `apps/bots-server/src/sessions/prefix.ts`, `apps/bots-server/src/tools/{catalog,scopes,executors,grants}.ts`, `package.json` do bots-server, `bun.lock`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.8.1], [4.1.1].

### [4.8.3] Tile Skills: lista, editor, versões, importação e atribuição
- **Escopo:** desenhar e implementar o tile Skills em Ferramentas: lista com busca, editor de `SKILL.md` com validação ao vivo, histórico de versões com diferença e "voltar para esta versão", importar (arrastar zip ou colar link do GitHub) com prévia e confirmação, e a seção "Skills" na tela do bot (ligar, desligar e fixar versão). Registrar no `DESIGN.md`.
- **Arquivos tocados:** `apps/web/src/bots/skills/{SkillsPage,SkillEditor,SkillVersions,ImportSheet,BotSkills}.tsx`, `apps/web/src/bots/{ToolsHubPage,BotPages}.tsx`, `apps/web/src/lib/bots/{skills,api}.ts`, `apps/web/src/App.tsx`, `packages/i18n/{pt-BR,en}.json`, `DESIGN.md`.
- **Dependências:** [4.8.1].
