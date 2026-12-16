# Spec M3-03: Abrir na ADE e revisar PRs dos bots

[Épico #73](https://github.com/petzada/disruptive/issues/73). ADRs 0002, 0003, 0004, 0009. Contratos: [ade-rpc](../../contracts/ade-rpc.md), [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Fechar o ciclo de volta **bot → ADE**: quando um bot abre uma PR ou prepara uma branch/tarefa, ele só sugere por meio de um cartão **"Abrir na ADE"**. O dono clica no cartão, e a ADE abre a PR numa thread local de revisão (worktree com a branch da PR) e na tela dedicada de revisão de PR (tela `11-revisar-pr`), com diff, comentários em linha, aprovação, pedido de mudanças e merge — tanto para PRs dos bots quanto para PRs próprias da ADE.

## Fora de escopo

- O bot abrir threads, clonar repositórios ou executar qualquer comando no PC sem clique explícito do dono (proibido pelo ADR 0002).
- Revisão de PRs no PWA do celular (a ADE só existe no desktop; no PWA o cartão mostra o link da PR no GitHub e orienta a abrir no desktop).
- Merge automático por bot sem permissão (controlado por [M3-01](01-proxy-git.md) e [M3-05](05-rotinas.md)).
- Revisão de forges fora do GitHub.

## Referências

- **ADRs:** [0002](../../adr/0002-arquitetura-pc-vps.md) (§Bots e o PC — "Abrir na ADE"), [0003](../../adr/0003-ade.md) (§Thread = worktree, §Layout, §Git e GitHub), [0009](../../adr/0009-design-e-i18n.md).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §B14, §D4 (diff em tela própria, padrão da tela 11), §D9 (Revisar PR: as suas e as dos bots, com diff, comentário, aprovação e merge).
- **Mapa de reaproveitamento:** [`docs/08-mapa-reaproveitamento.md`](../../08-mapa-reaproveitamento.md) — `T3/packages/source-control-github`, `T3/apps/server/src/pullRequest/`, `@pierre/diffs` (já portado em `apps/web/src/diff/`).
- **Telas:** `design/screens/11-revisar-pr.html` e `design/screens/11-revisar-pr-estados.js`.
- **Base existente (M1/M2):** `apps/web/src/diff/` (`DiffView.tsx`, `FileTree.tsx`, `FileSection.tsx`, `lib/diff/comments.ts`), `apps/ade-server/src/prWatch/`, `apps/ade-server/src/github/`, `apps/bots-server/src/tools/catalog.ts`.

## Modelo de dados e migrações

Migração Postgres reservada (`bots-server`): **0013** (`0013_abrir_ade.sql`), aditiva e compatível com rollback.

- **`ade_suggestion`**: cartões "Abrir na ADE" gerados por bots via ferramenta autorizada do gateway (`ade.suggest_open`).
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `bot_id uuid NOT NULL`
  - `project_id uuid NOT NULL` — FK composta `(workspace_id, bot_id, project_id)` para `bot_project`
  - `conversation_id uuid NOT NULL` — FK composta `(workspace_id, conversation_id)` para `conversation (workspace_id, id) ON DELETE CASCADE`
  - `message_id uuid` — opcional, associa o cartão à mensagem da DM
  - `run_id uuid NOT NULL`
  - `kind text NOT NULL CHECK (kind IN ('pr', 'branch', 'task'))`
  - `repo text NOT NULL` — `owner/name` normalizado (conferido contra `project_repo`)
  - `pr_number integer CHECK (pr_number IS NULL OR pr_number > 0)`
  - `branch text` — branch de origem (obrigatória para `kind IN ('pr', 'branch')`)
  - `base_branch text` — branch alvo (ex.: `main`)
  - `title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200)`
  - `summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 2000)`
  - `url text` — URL `https://github.com/<owner>/<repo>/pull/<n>` validada pelo servidor
  - `opened_at timestamptz` — preenchido quando o dono clica em "Abrir na ADE"
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - `UNIQUE (workspace_id, id)`

No `ade-server` (SQLite), extensão aditiva na tabela `threads` (próxima migração local do `ade-server`) para registrar `review_pr_number`, `review_pr_repo`, `review_bot_id` opcionais quando a thread foi criada em modo de revisão de PR.

## Contrato

Ver adições **M3 · Abrir na ADE e revisar PRs** em [docs/contracts/bots-rpc.md](../../contracts/bots-rpc.md) e [docs/contracts/ade-rpc.md](../../contracts/ade-rpc.md).

### Lado `bots-server`
- Ferramenta no gateway (`DEFAULT_TOOL_CATALOG`): `ade.suggest_open` (`toolClass: "read"` ou `"scoped_write"`, escopo `ade:suggest` — não executa nada no PC, apenas grava `ade_suggestion` e emite `ade-suggestion.created`).
  - O servidor valida que `repo` pertence a `project_repo` do projeto ativo do turno, que `url` (se presente) é `https://github.com/<repo>/...` e que `branch` não contém caracteres de controle ou flags (`-`).
  - Se a chamada `git.open_pr` ([M3-01](01-proxy-git.md)) for bem-sucedida, o servidor também pode criar automaticamente um `ade_suggestion` (`kind: "pr"`) vinculado ao turno.
- Rotas `/api/v1`:
  - `GET /conversations/:id/suggestions` (ou incluído nos metadados de cards da conversa)
  - `POST /ade-suggestions/:id/opened` — marca `opened_at` após o clique do dono no desktop (idempotente).

### Lado `ade-server`
- `pr.openForReview`: `{ repo, prNumber, branch?, botId?, suggestionId? }` → `{ thread, projectId, pr }`.
  - Localiza o projeto local correspondente a `repo` (comparando `remoteUrl` normalizado para `owner/name`).
  - Se o repositório ainda não está no PC, retorna erro tipado `RepoNotCloned { repo }` para a UI oferecer o diálogo de clone existente (`project.clone`) antes de abrir a revisão.
  - Faz `git fetch origin pull/<n>/head:dsr/pr-<n>` (ou `origin/<branch>`), cria a worktree de revisão sem rodar scripts arbitrários sem aviso e cria/reutiliza a thread de revisão vinculada à PR.
- `pr.getReview`: `{ threadId }` → `{ pr: PrDetail, files: DiffFile[], reviews: PrReview[], threads: PrReviewCommentThread[], checks: PrCheck[] }`.
- `pr.submitReview`: `{ threadId, event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT", body?, comments?: { path, line, side: "LEFT"|"RIGHT", body }[] }` → `{ reviewId, state }`.
- `pr.merge`: `{ threadId, method: "squash" | "merge" | "rebase", commitTitle?, commitMessage? }` → `{ merged: true, sha }`.
  - Após o merge, atualiza `Thread.pr.state = "merged"` e aciona a limpeza pós-merge de worktree do M1-02.

## Regras de segurança

1. **Zero execução remota no PC:** o `bots-server` nunca envia comando ao `ade-server`. O cartão `ade_suggestion` é puramente passivo; a ação só acontece quando o dono clica no botão "Abrir na ADE" no desktop.
2. **Validação estrita de `repo`, `branch` e `url`:** no `bots-server` e novamente no `ade-server`, rejeitar qualquer `branch` começando com `-` (injeção de argumento em `git`), URLs fora de `https://github.com/` e `prNumber` não inteiro positivo.
3. **Conteúdo da PR é não confiável na revisão:** título, corpo e comentários da PR exibidos na UI passam sempre por renderização segura (sem HTML cru). Se o dono enviar um comentário de volta ao bot ou ao agente local, o texto externo entra claramente delimitado.
4. **Setup da worktree em PR de revisão:** ao abrir uma PR de bot numa worktree local, reutilizar as mesmas proteções do setup de worktree do M1-02 (nunca executar código do repositório automaticamente sem passar pelo fluxo normal da ADE).
5. **Merge explícito pelo dono:** o botão "Fazer merge" exige confirmação explícita (mostra método `squash`/`merge`/`rebase` e estado dos checks) e usa a autenticação GitHub da ADE (Vault → `GH_TOKEN` → `gh`).

## Critérios de aceite

- [ ] Quando um bot cria uma PR ou chama `ade.suggest_open`, aparece o cartão "Abrir na ADE" na DM (com repositório, `#PR`, branch, título e resumo).
- [ ] Clicar em "Abrir na ADE" no desktop encontra o projeto local pelo remoto, faz fetch da branch da PR, abre a thread de revisão e navega para a tela de revisão (padrão `11-revisar-pr`).
- [ ] Se o repositório não estiver clonado no PC, a UI oferece clonar (`project.clone`) e continua a abertura após o clone.
- [ ] A tela de revisão de PR exibe lista de arquivos com marcação "Visto", diff por arquivo (`@pierre/diffs`), comentários em linha existentes, formulário para adicionar comentários em linha, e ações: **Aprovar**, **Pedir mudanças** e **Fazer merge**.
- [ ] Ao clicar em "Pedir mudanças" numa PR de bot, o dono pode enviar o resumo dos comentários de volta à DM do bot (ou ao agente da thread local).
- [ ] Ao fazer merge pela tela de revisão, a PR fecha como mergeada no GitHub e a limpeza de worktree da ADE dispara normalmente.
- [ ] No PWA do celular, o cartão não tenta abrir a ADE e exibe link seguro da PR + aviso para abrir no desktop.
- [ ] Tela segue `11-revisar-pr.html`, Solid, tokens, teclado (`Esc` volta, `J`/`K` navega arquivos), contraste AA, temas claro/escuro e i18n pt-BR/en.

## Testes obrigatórios

1. **Validação de `ade.suggest_open` no gateway:** rejeita `repo` fora de `project_repo`, `branch` começando com `-`, `url` fora de `https://github.com/` e chamadas sem escopo.
2. **Abertura de PR no `ade-server`:** encontra projeto por remoto `https` e `ssh` normalizados; retorna `RepoNotCloned` quando ausente; rejeita `branch`/`prNumber` inválidos; reutiliza thread aberta para a mesma PR sem duplicar worktree.
3. **Submissão de review e merge no `ade-server`:** testa `APPROVE`, `REQUEST_CHANGES`, `COMMENT` com comentários em linha e `pr.merge` com API GitHub simulada, incluindo erro de conflito (`409`/`405`) e checks falhando.

## Implementação

### [3.3.1] Cartão "Abrir na ADE" no `bots-server` (`ade.suggest_open`)
- **Escopo:** migração `0013_abrir_ade.sql`, ferramenta `ade.suggest_open` no catálogo e gateway, criação automática opcional após `git.open_pr`, rotas de leitura e `POST /ade-suggestions/:id/opened`, evento `ade-suggestion.created`.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0013_abrir_ade.sql`, `apps/bots-server/src/tools/catalog.ts`, `apps/bots-server/src/handoffs/suggestions.ts`, `apps/bots-server/src/handoffs/suggestions.test.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/handoffs.ts`.
- **Dependências:** [3.1.2].

### [3.3.2] RPCs de revisão e merge de PR no `ade-server`
- **Escopo:** implementar `pr.openForReview`, `pr.getReview`, `pr.submitReview` e `pr.merge` no `ade-server` (usando o cliente GitHub existente em `apps/ade-server/src/github/`); migração aditiva no SQLite da ADE para metadados de PR em revisão; atualizar `packages/contracts/src/groups/pr.ts`.
- **Arquivos tocados:** `packages/contracts/src/groups/pr.ts`, `apps/ade-server/src/prWatch/review.ts`, `apps/ade-server/src/prWatch/review.test.ts`, `apps/ade-server/src/github/`, `apps/ade-server/src/persistence/`.
- **Dependências:** nenhuma (reaproveita M1).

### [3.3.3] Cartão "Abrir na ADE" na DM e tela de revisão de PR (tela 11)
- **Escopo:** renderizar cartão `AdeSuggestionCard` na DM do bot (desktop abre `pr.openForReview` ou diálogo de clone; PWA mostra link + aviso); evoluir `apps/web/src/diff/DiffView.tsx` para suportar revisão de PR do GitHub (comentários em linha, status de checks, botões Aprovar / Pedir mudanças / Fazer merge e envio de retorno ao bot).
- **Arquivos tocados:** `apps/web/src/bots/AdeSuggestionCard.tsx`, `apps/web/src/bots/Conversation.tsx`, `apps/web/src/pwa/Pwa.tsx`, `apps/web/src/diff/{DiffView,PrReviewBar,FileSection}.tsx`, `apps/web/src/lib/diff/prReview.ts`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [3.3.1], [3.3.2].
