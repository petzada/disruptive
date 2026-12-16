# Spec M3-02: Passar caso ADE → bot

[Épico #72](https://github.com/petzada/disruptive/issues/72). ADRs 0002, 0003, 0004, 0009. Contratos: [ade-rpc](../../contracts/ade-rpc.md), [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Permitir que o dono passe um caso em andamento na ADE (thread local no PC) para um bot na VPS — na DM do bot ou no contexto de um projeto de bots vinculado ao repositório — enviando um resumo editável (objetivo, feito, falta, arquivos), a branch da worktree enviada por `git push` e os arquivos/anexos citados, sem despejar a transcrição inteira da thread.

## Fora de escopo

- Enviar a transcrição completa da thread por padrão (explicitamente proibido pelo ADR 0002 §Bots e o PC).
- O bot executar comandos no PC ou ler arquivos diretamente do disco local da ADE.
- Handoff para canais com múltiplos bots e roteador Jev (canais entram no M4; no M3 o destino é sempre uma DM de um bot, opcionalmente no contexto de um projeto de bots).
- Transferência de arquivos binários grandes (> 5 MB) ou diretórios inteiros (o código vai via branch no GitHub pelo `push`; arquivos anexados são apenas trechos/documentos citados dentro do limite).

## Referências

- **ADRs:** [0002](../../adr/0002-arquitetura-pc-vps.md) (§Bots e o PC — "Passar o caso"), [0003](../../adr/0003-ade.md) (§Compactação, §Git e GitHub), [0004](../../adr/0004-bots.md) (§Projetos de bots), [0009](../../adr/0009-design-e-i18n.md).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §B13, §D7 (`@bot` no composer), §F4 (ADE mostra bots do projeto vinculado primeiro no handoff), §H (resumo do handoff com Claude Haiku 5.5 via API, chave no Vault).
- **Mapa de reaproveitamento:** [`docs/08-mapa-reaproveitamento.md`](../../08-mapa-reaproveitamento.md) — `T3/apps/server/src/orchestration-v2/ContextHandoffService.ts` e `apps/ade-server/src/orchestration/compaction.ts` (reaproveitar pipeline de resumo com Haiku 5.5 + fallback).
- **Base existente (M1/M2):** `apps/ade-server/src/git/` (`git.push`, `git.status`), `apps/ade-server/src/orchestration/compaction.ts`, `apps/bots-server/src/bots/routes.ts` (`POST /bots/:id/dm`, `POST /conversations/:id/messages`).

## Modelo de dados e migrações

Migração Postgres reservada (`bots-server`): **0012** (`0012_passar_caso.sql`), aditiva e compatível com rollback.

- **`case_handoff`**: registro estruturado do caso entregue pela ADE.
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `bot_id uuid NOT NULL`
  - `project_id uuid NOT NULL` — FK composta `(workspace_id, bot_id, project_id)` para `bot_project`
  - `conversation_id uuid NOT NULL` — FK composta `(workspace_id, conversation_id)` para `conversation (workspace_id, id) ON DELETE CASCADE`
  - `message_id uuid NOT NULL` — FK composta `(workspace_id, conversation_id, message_id)` para `message`
  - `source_thread_id text NOT NULL` — identificador opaco da thread local na ADE (apenas referência, sem caminho de disco do PC)
  - `repo text` — `owner/name` normalizado (opcional quando a thread não tem remoto GitHub)
  - `branch text` — nome da branch enviada por push (ex.: `dsr/corrigir-imposto`), opcional se não houve push
  - `commit_sha text` — SHA de 40 caracteres hex do HEAD enviado, opcional
  - `summary jsonb NOT NULL` — `{ objective, done, remaining, notes? }` validado por `CHECK`
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - `UNIQUE (workspace_id, id)`
- **`case_handoff_file`**: arquivos citados e anexados no handoff (metadados + conteúdo textual ou referência de caminho no repo).
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `handoff_id uuid NOT NULL` — FK composta `(workspace_id, handoff_id)` para `case_handoff (workspace_id, id) ON DELETE CASCADE`
  - `path text NOT NULL` — caminho relativo dentro do repositório (sem `..`, sem prefixo `/` ou letra de drive do Windows)
  - `kind text NOT NULL CHECK (kind IN ('repo_ref', 'snippet'))`
  - `excerpt text` — opcional (somente para `snippet`, até 32 KB UTF-8, sem segredos)
  - `sha256 text` — resumo opcional do conteúdo enviado
  - `created_at timestamptz NOT NULL DEFAULT now()`

No `ade-server` (SQLite), nenhuma tabela nova obrigatória: opcionalmente um marcador `Marker { kind: "handed-off", botName, projectName, handoffId }` na timeline da thread local (extensão aditiva de `Part` em `ade-rpc.md`).

## Contrato

Ver adições **M3 · Passar caso** em [docs/contracts/ade-rpc.md](../../contracts/ade-rpc.md) e [docs/contracts/bots-rpc.md](../../contracts/bots-rpc.md).

Fluxo em duas etapas explícitas (sempre iniciadas pelo dono):
1. **Preparação local na ADE (`handoff.prepare` em `ade-rpc.md`):**
   - Entrada: `{ threadId }`.
   - O `ade-server` lê a thread, verifica `git.status` (branch, commits não enviados, alterações sem commit, remoto `owner/name`), lista arquivos modificados/citados na thread e gera o resumo estruturado `{ objective, done, remaining }` usando Claude Haiku 5.5 via API (chave do Vault/keyring) ou fallback no provedor da thread (mesmo mecanismo da compactação M1-04).
   - Resposta: `{ threadId, repo?, branch?, dirty, unpushedCommits, summary: { objective, done, remaining }, suggestedFiles: { path, selected, sizeBytes }[], generatedBy }`.
   - Não faz push nem envia nada ainda: tudo abre editável no modal/drawer da UI.
2. **Confirmação e envio:**
   - Se o dono marcar "Enviar branch (push)" (ligado por padrão quando há remoto), a UI chama `handoff.pushBranch({ threadId, commitMessage? })` no `ade-server` (se houver mudanças sem commit e o dono optar por commitar, faz commit + push; senão avisa e exige escolha explícita — nunca commita silenciosamente).
   - Para arquivos citados marcados como trecho (`snippet`, ex.: arquivo não rastreado ou nota), `handoff.readExcerpts({ threadId, paths })` lê com validação de caminho dentro da worktree e limite de tamanho (máx. 10 arquivos, 32 KB por arquivo, 128 KB no total).
   - A UI envia `POST /api/v1/handoffs` no `bots-server` com `Idempotency-Key`, `{ botId, projectId, sourceThreadId, repo?, branch?, commitSha?, summary, files }` e `clientMessageId`.
   - O `bots-server` valida que o bot pertence ao projeto, persiste `case_handoff`, `case_handoff_file` e a mensagem `owner` estruturada na DM do `(botId, projectId)` na mesma transação, dispara o turno do bot (`202` com `{ handoffId, conversationId, messageId, runId }`) e emite `message.created` + `handoff.created`.
   - A ADE grava o marcador `handed-off` na thread local (`handoff.recordSent`).

## Regras de segurança

1. **Nunca vazar caminhos locais nem segredos do PC:** caminhos enviados no handoff são estritamente relativos à raiz do repositório (`src/checkout/tax.ts`), nunca `C:\Users\...`. O `ade-server` recusa anexar arquivos `.env*`, chaves privadas (`*.pem`, `*.key`, `id_ed25519*`) ou arquivos fora da worktree (`InvalidPath`).
2. **Sem transcrição completa:** o resumo é sempre condensado e editável pelo dono antes do envio; a transcrição bruta da thread nunca é enviada automaticamente.
3. **Sem ação silenciosa no git:** se a worktree estiver suja (`dirty: true`), a UI informa claramente e oferece "Commitar e enviar branch" (com mensagem editável) ou "Enviar apenas os commits já feitos".
4. **Escopo no `bots-server`:** o `bots-server` valida `bot_project` e, se `repo` for informado e o projeto tiver repositórios configurados, alerta na UI caso `repo` não esteja em `project_repo` (sem conceder acesso ao repositório automaticamente; o dono pode autorizar em [M3-01](01-proxy-git.md)).
5. **Origem confiável do dono:** o handoff parte sempre de dispositivo desktop autenticado e ação explícita do dono, entrando como mensagem `role: "owner"`, `untrusted: false`, e gera registro de auditoria (`handoff.created`, sem o texto do resumo).
6. **Indisponibilidade da VPS:** se a VPS estiver fora, o botão "Passar para bot" mostra o aviso de conexão e mantém o rascunho editado no diálogo para nova tentativa, sem perder o trabalho.

## Critérios de aceite

- [ ] A partir do cabeçalho da thread (e de `@bot` no composer), abrir "Passar caso" gera um resumo editável com objetivo, feito, falta e lista de arquivos citados.
- [ ] Quando o repositório da ADE está ligado a um projeto de bots (`project_repo`), os bots desse projeto aparecem primeiro no seletor de destino; os demais e Pessoal vêm depois.
- [ ] Ao confirmar com push ativo, o `ade-server` envia a branch da worktree e o `bots-server` recebe `repo`, `branch`, `commitSha`, resumo e arquivos, criando o caso na DM do bot no projeto escolhido.
- [ ] A DM do bot exibe um cartão estruturado do caso (branch, repo, resumo, arquivos) e inicia o turno do bot no contexto correto do projeto.
- [ ] A thread local na ADE exibe o marcador "Caso passado para <bot>" com link para abrir a DM do bot.
- [ ] Arquivos `.env`, chaves privadas e caminhos fora da worktree são recusados antes de sair do PC.
- [ ] Repetir o envio com a mesma `Idempotency-Key` não duplica o handoff nem a mensagem no bot.
- [ ] UI em Solid, apenas tokens de `packages/tokens`, teclado completo (`Esc` fecha, `Ctrl+Enter` envia), contraste AA, temas claro/escuro e i18n pt-BR/en.

## Testes obrigatórios

1. **Validação de arquivos no `ade-server`:** recusa de `.env`, `*.key`, `*.pem`, path traversal (`../`) e limites de quantidade/tamanho de trechos.
2. **Idempotência e escopo no `bots-server`:** `POST /api/v1/handoffs` com mesma `Idempotency-Key` retorna o mesmo resultado; bot fora do projeto retorna `403`; payload malformado retorna `400`; auditoria gravada sem vazar conteúdo.
3. **Fluxo UI com VPS fora e worktree suja:** preservar resumo editado em caso de erro de rede e impedir commit silencioso.

## Implementação

### [3.2.1] Preparação de resumo e leitura segura de arquivos no `ade-server`
- **Escopo:** implementar `handoff.prepare`, `handoff.pushBranch`, `handoff.readExcerpts` e `handoff.recordSent` em `apps/ade-server` (reaproveitando o summarizer Haiku 5.5 de `compaction.ts`); estender `packages/contracts` (`groups/handoff.ts` e marcador `handed-off`).
- **Arquivos tocados:** `packages/contracts/src/groups/handoff.ts`, `packages/contracts/src/rpc.ts`, `apps/ade-server/src/handoff/{service,excerpts}.ts`, `apps/ade-server/src/handoff/service.test.ts`, `apps/ade-server/src/orchestration/`.
- **Dependências:** nenhuma (reaproveita M1).

### [3.2.2] Endpoint `POST /api/v1/handoffs` e persistência no `bots-server`
- **Escopo:** migração `0012_passar_caso.sql`, store, rota `POST /api/v1/handoffs` e `GET /api/v1/handoffs/:id`, integração com criação de mensagem/turno na DM do `(botId, projectId)`, evento `handoff.created` e auditoria.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0012_passar_caso.sql`, `apps/bots-server/src/handoffs/{store,routes}.ts`, `apps/bots-server/src/handoffs/handoffs.test.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/handoffs.ts`.
- **Dependências:** [3.1.1] (usa `project_repo` para ordenação/aviso de repositório).

### [3.2.3] Diálogo "Passar caso" na ADE e cartão de handoff na DM do bot
- **Escopo:** botão no cabeçalho da thread e atalho via `@bot` no composer; modal editável (destino bot + projeto com bots do repo primeiro, resumo editável, opção de push, seleção de arquivos); renderização do cartão de caso na `Conversation.tsx` e do marcador `handed-off` na `Timeline.tsx`.
- **Arquivos tocados:** `apps/web/src/thread/HandoffDialog.tsx`, `apps/web/src/thread/ThreadView.tsx`, `apps/web/src/thread/Composer.tsx`, `apps/web/src/thread/Timeline.tsx`, `apps/web/src/bots/Conversation.tsx`, `apps/web/src/lib/bots/api.ts`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [3.2.1], [3.2.2].
