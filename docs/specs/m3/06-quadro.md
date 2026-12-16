# Spec M3-06: Quadro de tarefas

[Épico #76](https://github.com/petzada/disruptive/issues/76). ADRs 0004, 0005, 0009. Contrato: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Oferecer um **quadro de tarefas** próprio do disruptive por projeto de bots (incluindo Pessoal), com colunas configuráveis (padrão: `A fazer`, `Em andamento`, `Em revisão`, `Feito`), atribuição de tarefas a bots que fazem a tarefa andar sozinha (via ferramentas do gateway) e **ligação opcional a uma issue do GitHub** (que importa o título/URL da issue e fecha junto com a PR quando a PR é mergeada).

## Fora de escopo

- Sincronização bidirecional completa com GitHub Projects v2, Jira, Linear ou Trello.
- Subtarefas aninhadas, sprints, pontos de história ou automações complexas de workflow.
- Criação automática de issues no GitHub sem ação explícita do dono ou ferramenta aprovada.

## Referências

- **ADRs:** [0004](../../adr/0004-bots.md) (§Projetos de bots), [0005](../../adr/0005-vault-e-conexoes.md) (§Token master do GitHub), [0009](../../adr/0009-design-e-i18n.md).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §E1 ("Quadro de tarefas em que a tarefa dada a um bot anda sozinha"), §F3, §I1 (Ferramentas em tiles: Tarefas), §K ("Quadro: próprio do disruptive, por projeto de bots. Uma tarefa pode ser ligada a uma issue do GitHub, que importa o título e fecha junto com a PR.").
- **Mapa de reaproveitamento:** [`docs/08-mapa-reaproveitamento.md`](../../08-mapa-reaproveitamento.md) — `A/packages/engine/src/{issues,issue-columns}.ts`. Registrar origem em `THIRD_PARTY_NOTICES.md` ao portar.
- **Base existente (M2):** `apps/bots-server/src/tools/catalog.ts` (`issues.list`, `issues.update`), `apps/bots-server/src/vault/resolve.ts` (`resolveForProxy(..., "github_master")`).

## Modelo de dados e migrações

Migração Postgres reservada (`bots-server`): **0016** (`0016_quadro_tarefas.sql`), aditiva e compatível com rollback.

- **`board_column`**: colunas do quadro de um projeto de bots.
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `project_id uuid NOT NULL` — FK composta `(workspace_id, project_id)` para `project (workspace_id, id) ON DELETE CASCADE`
  - `slug text NOT NULL CHECK (slug ~ '^[a-z0-9_-]{1,40}$')` — slugs padrão criados sob demanda na primeira leitura/escrita do projeto: `todo`, `in_progress`, `in_review`, `done`
  - `name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60)`
  - `position integer NOT NULL CHECK (position >= 0)`
  - `is_done boolean NOT NULL DEFAULT false` — identifica coluna de conclusão (para mover automaticamente quando a PR ligada fecha/mergeia)
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - `UNIQUE (workspace_id, project_id, slug)` e `UNIQUE (workspace_id, project_id, id)`
- **`board_task`**: tarefa do quadro de um projeto de bots.
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `project_id uuid NOT NULL`
  - `column_id uuid NOT NULL` — FK composta `(workspace_id, project_id, column_id)` para `board_column (workspace_id, project_id, id) ON DELETE RESTRICT`
  - `title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200)`
  - `description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 16000)`
  - `position integer NOT NULL DEFAULT 0 CHECK (position >= 0)`
  - `assigned_bot_id uuid` — opcional; quando definido, FK composta `(workspace_id, assigned_bot_id, project_id)` para `bot_project` (impede atribuir a bot fora do projeto)
  - `conversation_id uuid` — DM onde o bot trabalha na tarefa (opcional)
  - `github_repo text` — `owner/name` normalizado (deve estar em `project_repo` no momento do vínculo)
  - `github_issue_number integer CHECK (github_issue_number IS NULL OR github_issue_number > 0)`
  - `github_issue_url text`
  - `github_pr_number integer CHECK (github_pr_number IS NULL OR github_pr_number > 0)`
  - `github_pr_url text`
  - `version integer NOT NULL DEFAULT 1 CHECK (version >= 1)`
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - `updated_at timestamptz NOT NULL DEFAULT now()`
  - `UNIQUE (workspace_id, id)`
  - `UNIQUE (workspace_id, project_id, github_repo, github_issue_number)` (parcial `WHERE github_repo IS NOT NULL AND github_issue_number IS NOT NULL`)
  - `CHECK ((github_repo IS NULL AND github_issue_number IS NULL AND github_issue_url IS NULL) OR (github_repo IS NOT NULL AND github_issue_number IS NOT NULL))`

## Contrato

Ver seção **M3 · Quadro de tarefas** em [docs/contracts/bots-rpc.md](../../contracts/bots-rpc.md).

Resumo das rotas `/api/v1`:
- `GET /projects/:projectId/board?limit=&after=` — retorna `{ columns: BoardColumn[], tasks: BoardTask[], nextCursor: string | null }` (cria as 4 colunas padrão de forma idempotente se o projeto ainda não tiver colunas). As tarefas são paginadas por cursor (`limit` 1–100, padrão 50); detalhes em `bots-rpc.md`.
- `POST /projects/:projectId/board/columns`, `PATCH /projects/:projectId/board/columns/:columnId`, `DELETE /projects/:projectId/board/columns/:columnId` (recusa excluir coluna com tarefas com `409 conflict`).
- `POST /projects/:projectId/tasks` — cria tarefa (`{ title?, description?, columnId?, assignedBotId?, githubIssue?: { repo, number }, startBot?: boolean }`).
  - Se `githubIssue` for informado, o servidor consulta a issue no GitHub via `resolveForProxy(..., "github_master")`, importa `title` (se não sobrescrito) e `url`, e grava o vínculo.
  - Se `assignedBotId` e `startBot: true`, inicia o turno do bot na DM do projeto com o contexto da tarefa (incluindo `Closes #N` quando houver issue ligada) e move a tarefa para `in_progress`.
- `PATCH /projects/:projectId/tasks/:taskId` — exige `version`, permite editar `title`, `description`, `columnId`, `position`, `assignedBotId`, `githubPrNumber`/`githubPrUrl`.
- `DELETE /projects/:projectId/tasks/:taskId` — exclui a tarefa (não fecha a issue no GitHub).
- `GET /projects/:projectId/github-issues?repo=&query=&page=` — lista issues abertas de um repositório de `project_repo` para o seletor "Ligar issue" na UI (usa `resolveForProxy`, nunca expõe token).

### Ferramentas do bot no gateway
- `issues.list` (`read`, `issues:read`): lista tarefas do quadro do projeto ativo (`scope.projectId`).
- `issues.update` (`scoped_write`, `issues:write`): permite ao bot atribuído mover a própria tarefa entre colunas (ex.: `in_progress` → `in_review`), anexar `githubPrNumber`/`githubPrUrl` (quando abrir PR via `git.open_pr`) ou adicionar nota de progresso. Nunca pode alterar tarefas de outro projeto nem excluir tarefas.
- Quando `git.open_pr` ([M3-01](01-proxy-git.md)) é chamado para uma tarefa ligada a uma issue `#N`, o corpo da PR inclui automaticamente `Closes #N`, de modo que o merge da PR fecha a issue no GitHub e (via webhook `pull_request` fechado/mergeado ou reconciliação ao consultar status) a tarefa move para a coluna `done`.

## Regras de segurança

1. **Escopo estrito por projeto:** o bot só lê e atualiza tarefas do `scope.projectId` do turno ativo. A FK composta `(workspace_id, assigned_bot_id, project_id)` impede no banco atribuir uma tarefa a um bot que não pertence ao projeto.
2. **Repositório da issue validado:** `github_repo` precisa pertencer a `project_repo` do projeto. A consulta ao GitHub usa exclusivamente `resolveForProxy(..., "github_master")` no servidor.
3. **Conteúdo da issue é não confiável:** título e corpo importados de uma issue do GitHub vêm de origem externa; quando enviados ao turno do bot, entram marcados como conteúdo externo (`untrusted: true` ou bloco delimitado de dado externo), nunca elevando permissão do bot.
4. **Concorrência otimista:** `PATCH` de tarefa exige `version` para evitar sobrescrita silenciosa entre o dono na UI e um bot atualizando a coluna ao mesmo tempo (`409 conflict`).
5. **Auditoria:** criação, atribuição a bot, vínculo com issue e mudanças de coluna feitas por bots são registradas na cadeia de auditoria (`board.task.*`).

## Critérios de aceite

- [ ] Cada projeto de bots (e Pessoal) exibe um quadro com as 4 colunas padrão (`A fazer`, `Em andamento`, `Em revisão`, `Feito`), com criação, edição, reordenação e movimentação de tarefas entre colunas (clique/menu e teclado, além de drag opcional).
- [ ] Ao criar uma tarefa ligada a uma issue do GitHub (de um repositório do projeto), o título e o link da issue são importados automaticamente.
- [ ] Ao atribuir uma tarefa a um bot e iniciar, o bot recebe a tarefa na DM do projeto, move a tarefa para `Em andamento` e, ao abrir PR via proxy de git, a PR inclui `Closes #N` e a tarefa avança para `Em revisão` com link da PR.
- [ ] Quando a PR vinculada é mergeada, a tarefa pode avançar automaticamente para `Feito`.
- [ ] Um bot no Projeto A não consegue listar nem mover tarefas do Projeto B (`403` / negado pelo gateway).
- [ ] Conflito de `version` ao mover tarefa simultaneamente retorna `409` e recarrega o estado mais recente sem perda silenciosa.
- [ ] UI em Solid, tokens, 100% navegável por teclado (mover tarefa de coluna por menu/atalho sem depender de mouse), contraste AA, temas claro/escuro e i18n pt-BR/en.

## Testes obrigatórios

1. **Isolamento e escopo do quadro:** teste com dois projetos e dois bots validando que `issues.list`/`issues.update` nunca cruzam `project_id` e que atribuir bot fora do projeto falha no servidor.
2. **Concorrência e vínculo GitHub:** teste de `version` divergente retornando `409`, deduplicação de `(project_id, github_repo, github_issue_number)` e importação de título com API GitHub simulada (sem vazar token).
3. **Teclado e estados da UI:** vazio, carregamento, erro de rede, criação com/sem issue e movimentação entre colunas por teclado.

## Implementação

### [3.6.1] Schema do quadro, API `/api/v1/projects/:projectId/board` e ferramentas no gateway
- **Escopo:** migração `0016_quadro_tarefas.sql`, portar lógica de colunas/tarefas (`issues.ts`, `issue-columns.ts` do `agentes.chat`), rotas de colunas/tarefas/issues do GitHub, integração com `issues.list` e `issues.update` no gateway e evento `board.changed`. Registrar porte em `THIRD_PARTY_NOTICES.md`.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0016_quadro_tarefas.sql`, `apps/bots-server/src/board/{store,github,routes,tools}.ts`, `apps/bots-server/src/board/board.test.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/board.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [3.1.1], [3.4.1].

### [3.6.2] UI do quadro de tarefas por projeto e seletor de issue do GitHub
- **Escopo:** criar `BoardPage.tsx` (acessível pelo tile **Tarefas** e pela página do projeto), cartões de tarefa com badge de bot/issue/PR, modal de criação/edição com busca de issues do GitHub do projeto e movimentação por teclado.
- **Arquivos tocados:** `apps/web/src/bots/{BoardPage,TaskDialog,IssueLinkPicker}.tsx`, `apps/web/src/bots/ProjectPage.tsx`, `apps/web/src/lib/bots/{board,api}.ts`, `apps/web/src/App.tsx`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [3.6.1], [3.4.3].
