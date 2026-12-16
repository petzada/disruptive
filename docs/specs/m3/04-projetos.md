# Spec M3-04: Projetos de bots

[Épico #74](https://github.com/petzada/disruptive/issues/74). ADRs 0002, 0004, 0005, 0009. Contrato: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Permitir criar, editar e organizar **projetos de bots** separados dos projetos da ADE, onde um mesmo bot pode atuar em N projetos com **técnica global** (identidade, instruções do bot, skills e memória de "como trabalho") e **isolamento estrito por projeto** (contexto/instruções do projeto, memória compartilhada de fatos, conectores, segredos, repositórios, quadro e rotinas). Na sidebar, cada projeto de bots aparece em sua seção recolhível, com **"Pessoal"** sempre por último.

## Fora de escopo

- Canais com vários bots e roteador Jev dentro dos projetos (entram no M4; no M3 cada projeto lista seus bots e abre a DM de cada bot no contexto daquele projeto).
- Escopos de WhatsApp e conectores MCP/OAuth por projeto (entram no M4; aqui o modelo de projeto já isola `project_id` para recebê-los sem quebra).
- Skills versionadas (`SKILL.md`, M4).
- Multiusuário ou compartilhamento de projeto entre contas.

## Referências

- **ADRs:** [0004](../../adr/0004-bots.md) (§Projetos de bots, §Memória e skills), [0005](../../adr/0005-vault-e-conexoes.md) (§Vault central na VPS — concessões por projeto), [0009](../../adr/0009-design-e-i18n.md).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §F1 a §F5.
- **Telas:** `design/screens/14-configuracoes-bots.html` e sidebar de `01-conversa-padrao.html` / `03-bot-conversa.html` (adaptada com seções por projeto de bots conforme §F5).
- **Base existente (M2):** `apps/bots-server/src/db/migrations/0001_schema_inicial.sql` (`project`, `bot_project`, índice `project_one_personal_idx`), `0004_conversas_mensagens.sql` (`conversation` por `(workspace_id, bot_id, project_id)`), `0005_memoria.sql` (`bot_memory` com `project_id` nulo para técnica global), `0008_vault_concessoes.sql` (`vault_grant.project_id`), `apps/web/src/shell/sidebar/BotsSection.tsx`.

## Modelo de dados e migrações

Migração Postgres reservada: **0014** (`0014_projetos_bots.sql`), aditiva e compatível com rollback.

- **Extensão aditiva em `project`:**
  - `description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500)`
  - `context text NOT NULL DEFAULT '' CHECK (char_length(context) <= 32000)` — instruções e contexto compartilhado do projeto, injetados no início da sessão do bot quando executa naquele projeto
  - `updated_at timestamptz NOT NULL DEFAULT now()`
  - `archived_at timestamptz` — arquivamento lógico (o projeto `personal = true` nunca pode ser arquivado: `CHECK (NOT (personal AND archived_at IS NOT NULL))`)
- **Extensão aditiva em `bot_project`:**
  - `removed_at timestamptz` — desvínculo lógico que revoga o acesso preservando histórico (conversas, sessões, turnos, feedback e propostas); revincular limpa `removed_at`.
- **`project_memory`**: memória compartilhada de fatos do projeto (visível a todos os bots vinculados ao projeto, nunca a bots de fora).
  - Nota de compatibilidade com rollback: não alteramos `bot_memory.bot_id NOT NULL` da `0005`; criamos `project_memory` como tabela aditiva própria.
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `project_id uuid NOT NULL` — FK composta `(workspace_id, project_id)` para `project (workspace_id, id) ON DELETE CASCADE`
  - `author_bot_id uuid` — opcional, FK composta para `bot` (quando escrita por um bot; `NULL` quando escrita pelo dono)
  - `content text NOT NULL CHECK (char_length(btrim(content)) BETWEEN 1 AND 8000)`
  - `external boolean NOT NULL DEFAULT false`
  - `document tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED NOT NULL`
  - `embedding vector(1024)`
  - `pending boolean GENERATED ALWAYS AS (embedding IS NULL) STORED NOT NULL`
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - Índices: `(workspace_id, project_id)` e `GIN (document)`.

## Contrato

Ver seção **M3 · Projetos de bots** em [docs/contracts/bots-rpc.md](../../contracts/bots-rpc.md).

Resumo das rotas `/api/v1`:
- `GET /projects` (`?includeArchived=false`) — retorna lista ordenada: projetos ativos por nome (A→Z) e **"Pessoal" sempre por último**. Cada item traz `{ id, name, description, context, personal, botIds, repos, archivedAt?, updatedAt }`.
- `POST /projects` — cria projeto nomeado (`personal` é sempre `false`, controlado pelo servidor), recebe `{ name, description?, context?, botIds?, repos? }`. Nome único por workspace (409 em duplicata).
- `GET /projects/:id`, `PATCH /projects/:id` (edita `name`, `description`, `context`; impede renomear/arquivar `personal`), `POST /projects/:id/archive` / `unarchive`.
- `POST /projects/:id/bots` (`{ botId }`) e `DELETE /projects/:id/bots/:botId` — vincula ou remove um bot do projeto.
  - Um bot removido de todos os projetos nomeados continua automaticamente em **Pessoal** (invariante §F2: "Um bot sem projeto fica em Pessoal"; a associação em Pessoal nunca é removida se for a única).
- `GET /projects/:id/memory`, `POST /projects/:id/memory` (`{ content }`), `DELETE /projects/:id/memory/:memoryId` — gestão pelo dono da memória compartilhada do projeto.

### Composição de contexto e busca de memória no servidor
- Ao iniciar ou retomar uma sessão no `bots-server` (`session.start` para `(botId, projectId)`):
  1. Instruções globais do bot (`bot.instructions`) + contexto do projeto ativo (`project.context`, delimitado claramente como contexto do projeto).
  2. Busca híbrida de memória (RRF k=60) combina:
     - técnicas globais do bot (`bot_memory` onde `bot_id = $botId AND project_id IS NULL`);
     - fatos do bot naquele projeto (`bot_memory` onde `bot_id = $botId AND project_id = $projectId`);
     - fatos compartilhados do projeto (`project_memory` onde `project_id = $projectId`).
  3. **Nunca** inclui linhas de qualquer outro `project_id`.
- Ferramenta `memory.search` e `memory.write` no gateway recebem `scope: "global" | "project"` (padrão `"project"`). Gravar técnica global (`scope: "global"`) nunca grava dados confidenciais de um projeto em outro; escrita com origem `untrusted` continua bloqueada pelo gateway.

## Regras de segurança

1. **Isolamento absoluto entre projetos:** toda consulta de memória, segredos (`vault_grant`), repositórios (`project_repo`), rotinas e tarefas filtra `workspace_id` e `project_id` no servidor a partir do turno verificado (`VerifiedRunScope`), nunca a partir de um `projectId` arbitrário enviado pelo runner.
2. **Revogação imediata ao remover bot do projeto:** `DELETE /projects/:id/bots/:botId` é um desvínculo lógico (`bot_project.removed_at`) que preserva o histórico (DMs, sessões, turnos, feedback e propostas), interrompe turnos ativos daquele bot naquele projeto, invalida credenciais HMAC de git emitidas para `(botId, projectId)` e impede novas leituras do Vault concedidas por `project_id`.
3. **Proteção do projeto Pessoal:** o servidor recusa arquivar, excluir ou remover o flag `personal` do projeto Pessoal (`403 forbidden`).
4. **Auditoria:** criação, edição de contexto, arquivamento, entrada/saída de bots e edição de repositórios do projeto são gravados na cadeia de auditoria (`project.*`).
5. **Segredos no contexto do projeto:** a UI alerta o dono para não colar chaves/senhas em `project.context` e oferece atalho para o Vault (`Ajustes › Chaves`).

## Critérios de aceite

- [ ] Criar, editar (nome, descrição, contexto, repositórios) e arquivar projetos de bots funciona ponta a ponta; nome duplicado retorna `409`.
- [ ] Um mesmo bot pode ser adicionado a 2 ou mais projetos e aparece listado na sidebar dentro de cada um deles.
- [ ] A sidebar lista os projetos de bots em seções recolhíveis abaixo dos projetos da ADE, sempre com **"Pessoal" por último**.
- [ ] Ao abrir a DM do mesmo bot a partir do Projeto A vs Projeto B, cada uma mantém histórico de conversa separado (`POST /bots/:id/dm` com `projectId`), contexto do projeto correspondente e memória isolada.
- [ ] Um bot executando no Projeto A enxerga suas técnicas globais (`project_id IS NULL`) e os fatos/repositórios/segredos do Projeto A, mas **nunca** enxerga fatos, repositórios ou segredos do Projeto B.
- [ ] Na página do projeto, o dono visualiza e gerencia: contexto (instruções), bots vinculados, repositórios, segredos com concessão ao projeto (resumo seguro vindo do Vault), memória compartilhada e atalhos para quadro e rotinas.
- [ ] O cofre (`Vault.tsx`) passa a listar todos os projetos reais vindos da VPS ao conceder acesso por projeto (substituindo a limitação temporária do M2).
- [ ] UI em Solid, tokens, teclado, contraste AA, temas claro/escuro e i18n pt-BR/en.

## Testes obrigatórios

1. **Isolamento entre projetos (servidor):** teste com 1 bot em 2 projetos (A e B), verificando que:
   - busca híbrida de memória no projeto A retorna técnicas globais + fatos de A, e zero fatos de B;
   - tentativa de `memory.search`, `secret.use` ou proxy de git usando `projectId` de B durante um turno em A é negada;
   - remover o bot do projeto A interrompe acesso imediato a segredos/repos de A.
2. **Invariantes do projeto Pessoal:** recusa de arquivamento/remoção e permanência automática de bot sem outro projeto em Pessoal.
3. **Ordenação da sidebar e isolamento de DM:** teste de UI garantindo "Pessoal" por último e alternância limpa de histórico entre `(bot, projeto A)` e `(bot, projeto B)`.

## Implementação

### [3.4.1] Schema de projetos, `project_memory` e API `/api/v1/projects`
- **Escopo:** migração `0014_projetos_bots.sql`, CRUD de projetos, associação `bot_project` com revogação de acesso ao remover bot, e rotas de memória compartilhada do projeto com auditoria.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0014_projetos_bots.sql`, `apps/bots-server/src/projects/{store,routes}.ts`, `apps/bots-server/src/projects/projects.test.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/projects.ts`.
- **Dependências:** [3.1.1] (reaproveita `project_repo`).

### [3.4.2] Isolamento de contexto e busca híbrida de memória por projeto
- **Escopo:** incluir `project.context` no `session.start`; estender a busca híbrida (`apps/bots-server/src/memory/`) para unir técnica global (`bot_memory.project_id IS NULL`), fatos do bot no projeto e `project_memory`, garantindo filtro antes do ranking RRF; cobrir com testes de isolamento entre 2 projetos.
- **Arquivos tocados:** `apps/bots-server/src/memory/{search,index}.ts`, `apps/bots-server/src/memory/isolation.test.ts`, `apps/bots-server/src/sessions/`, `apps/bots-server/src/bots/bridge.ts`.
- **Dependências:** [3.4.1].

### [3.4.3] Sidebar por projeto de bots, página do projeto e integração com Vault
- **Escopo:** atualizar `BotsSection.tsx` para agrupar bots por projeto recolhível com "Pessoal" por último; criar `ProjectPage.tsx` (contexto, bots, repositórios, segredos vinculados, memória compartilhada); atualizar `Vault.tsx` para usar a lista real de projetos da VPS.
- **Arquivos tocados:** `apps/web/src/shell/sidebar/BotsSection.tsx`, `apps/web/src/bots/ProjectPage.tsx`, `apps/web/src/bots/Vault.tsx`, `apps/web/src/lib/bots/{projects,roster,api}.ts`, `apps/web/src/App.tsx`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [3.4.1], [3.4.2].
