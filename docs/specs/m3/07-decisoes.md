# Spec M3-07: Decisões

[Épico #77](https://github.com/petzada/disruptive/issues/77). ADRs 0002, 0004, 0005, 0009. Contrato: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Criar a caixa única **Decisões** — com contagem de pendências na sidebar — reunindo tudo o que espera decisão do dono em um só lugar:
1. **Aprovações de ferramentas** dos bots (`tool_approval`, M2-07) e da ADE local (`Approval`, M1-03);
2. **Pedidos de chave** do Vault (`key_request`, M2-08);
3. **Propostas de instruções** nascidas de correções/recusas (`instruction_proposal`, M2-06 — substituindo o cartão provisório que ficava apenas na DM no M2);
4. **Propostas de rotina** (`routine_proposal`, M3-05);
5. **Propostas de memória** (fatos/técnicas sugeridos por bots para aprovação antes de entrar na memória global/projeto) e **rascunhos** (ex.: rascunhos de resposta/envio preparados por bots, já pronto para receber WhatsApp/e-mail no M4).

## Fora de escopo

- Envio real de e-mail ou WhatsApp ao aprovar um rascunho (os conectores chegam no M4; no M3 o tipo `draft` suporta rascunhos genéricos de texto/comentário/nota e prepara o contrato para M4).
- Aprovação em lote ("Aprovar tudo") de ações sensíveis ou gastos — por segurança, ações de risco alto, gastos e pedidos de chave exigem decisão individual.
- Delegação de aprovação a outros usuários (MVP é single-owner).

## Referências

- **ADRs:** [0004](../../adr/0004-bots.md) (§Memória e skills, §Rotinas, §Aprovações padrão), [0005](../../adr/0005-vault-e-conexoes.md) (§Cartão de chave), [0009](../../adr/0009-design-e-i18n.md) (§Padrões do Doug — Decisões).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §I1 ("caixa Decisões (aprovações, perguntas, propostas de rotina e memória, rascunhos de WhatsApp), com contagem na sidebar").
- **Telas:** `design/screens/04-aprovacoes.html` e `04-aprovacoes-estados.js` (abas "Esperando você" e "Resolvidas hoje", atalhos `J`/`K` para navegar e `Ctrl+Enter` para aprovar, link "Abrir conversa").
- **Base existente (M2):** `apps/bots-server/src/approvals/`, `apps/bots-server/src/key-requests/`, `apps/bots-server/src/memory/` (`instruction_proposal`), `apps/web/src/bots/ApprovalsPage.tsx`, `apps/web/src/bots/BotApprovalCard.tsx`, `apps/web/src/lib/bots/approvals.ts`, `apps/web/src/lib/thread/approvals.ts`.

## Modelo de dados e migrações

Migração Postgres reservada (`bots-server`): **0017** (`0017_decisoes.sql`), aditiva e compatível com rollback.

As tabelas `tool_approval` (0007), `key_request` (0008), `instruction_proposal` (0005) e `routine_proposal` (0015) permanecem como fontes de verdade de seus respectivos domínios. A migração `0017` adiciona:

- **`memory_proposal`**: proposta de adição ou edição de memória (técnica global ou fato de projeto) que requer aceite do dono.
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `bot_id uuid NOT NULL`
  - `project_id uuid NOT NULL` — FK composta para `bot_project`
  - `conversation_id uuid NOT NULL` — FK composta para `conversation`
  - `run_id uuid`
  - `scope text NOT NULL CHECK (scope IN ('global', 'project'))`
  - `proposed_content text NOT NULL CHECK (char_length(btrim(proposed_content)) BETWEEN 1 AND 8000)`
  - `reason text NOT NULL DEFAULT '' CHECK (char_length(reason) <= 500)`
  - `external boolean NOT NULL DEFAULT false`
  - `state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'rejected'))`
  - `version integer NOT NULL DEFAULT 1 CHECK (version >= 1)`
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - `decided_at timestamptz`
  - `CHECK ((state = 'pending' AND decided_at IS NULL) OR (state <> 'pending' AND decided_at IS NOT NULL))`
- **`decision_draft`**: rascunhos preparados por bots aguardando revisão/envio ou descarte pelo dono (estrutura compatível com rascunhos de WhatsApp/e-mail no M4 e notas/comentários no M3).
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `bot_id uuid NOT NULL`
  - `project_id uuid NOT NULL` — FK composta para `bot_project`
  - `conversation_id uuid NOT NULL` — FK composta para `conversation`
  - `run_id uuid`
  - `channel_kind text NOT NULL CHECK (channel_kind IN ('note', 'github_comment', 'email', 'whatsapp'))`
  - `target text NOT NULL CHECK (char_length(btrim(target)) BETWEEN 1 AND 256)`
  - `subject text CHECK (subject IS NULL OR char_length(subject) <= 256)`
  - `body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 16000)`
  - `state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'discarded', 'expired'))`
  - `version integer NOT NULL DEFAULT 1 CHECK (version >= 1)`
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - `decided_at timestamptz`
- Índices parciais em `memory_proposal` e `decision_draft` para `(workspace_id, created_at DESC, id DESC) WHERE state = 'pending'`, acelerando o feed unificado e a contagem da sidebar.

## Contrato

Ver seção **M3 · Decisões** em [docs/contracts/bots-rpc.md](../../contracts/bots-rpc.md).

- **`GET /api/v1/decisions`** (`?state=pending|resolved&kind=&botId=&projectId=&after=&limit=50`):
  - Agrega, em ordem estável (`createdAt DESC, id DESC`), os itens do workspace provenientes de:
    - `tool_approval` (`kind: "approval"`)
    - `key_request` (`kind: "key_request"`)
    - `instruction_proposal` (`kind: "instruction_proposal"`)
    - `routine_proposal` (`kind: "routine_proposal"`)
    - `memory_proposal` (`kind: "memory_proposal"`)
    - `decision_draft` (`kind: "draft"`)
  - Retorna `{ items: DecisionItem[], counts: { pending, byKind }, nextCursor }`.
  - Nunca inclui valores de segredos nem argumentos brutos de ferramentas.
- **Rotas de decisão específicas** (cada uma mantendo sua validação transacional, controle de `version`, idempotência e auditoria):
  - `POST /approvals/:id/decision` (já existe no M2)
  - `POST /key-requests/:id/resolve` (já existe no M2)
  - `POST /proposals/:id/decision` (já existe no M2 — instruções)
  - `POST /routine-proposals/:id/decision` (M3-05)
  - `POST /memory-proposals/:id/decision` (`{ version, decision: "accept" | "reject", editedContent? }`)
  - `POST /drafts/:id/decision` (`{ version, decision: "approve" | "discard", editedBody? }`)
- **Eventos em tempo real:** além de `approval.changed`, `key-request.changed` e `proposal.changed`, adiciona `decision.changed` `{ kind, id, state, pendingCount }` para manter o contador da sidebar e a lista sincronizados entre desktop e PWA sem recarregar tudo.
- **Composição na UI Desktop:** a tela **Decisões** no desktop combina na mesma lista os itens pendentes do `bots-server` e as aprovações/perguntas pendentes das threads locais da ADE (`ade-server`), exibindo na sidebar a soma total (`pendingBots + pendingAde`). No PWA do celular, exibe apenas os itens da VPS.

## Regras de segurança

1. **Parâmetros imutáveis em aprovações de ferramentas:** a tela Decisões nunca permite alterar os argumentos de uma `tool_approval` (o `args_hash` continua travado no servidor). Edição antes de aprovar só é permitida onde a spec autoriza explicitamente (`editedContent` em `memory_proposal`, `editedBody` em `decision_draft`, e `overrides` restritos em `routine_proposal`).
2. **Conteúdo externo nunca gera autorização:** propostas de memória ou rascunhos originados de conteúdo externo (`external: true`) exibem aviso visual explícito de origem externa e nunca são auto-aprovados.
3. **Conflito de versão e múltiplos dispositivos:** aprovar no PWA e tentar aprovar/negar no desktop retorna `409 conflict` em divergência ou `200` idempotente na mesma decisão; a UI sincroniza via `decision.changed` e desabilita botões durante o envio.
4. **Sem segredos no feed:** `key_request` no feed de Decisões traz apenas finalidade, nome sugerido e escopo; o valor digitado no cartão de chave vai direto para `POST /secrets` + `POST /key-requests/:id/resolve` e é limpo da memória do componente (mesma regra de M2-08).
5. **Substituição limpa do cartão da DM (M2):** na DM do bot, propostas de instrução/memória/rotina continuam mostrando um cartão compacto com link para **Decisões** (ou ação direta sincronizada), removendo a duplicação de estado entre DM e caixa central.

## Critérios de aceite

- [ ] A sidebar mostra o item **Decisões** com contador de pendências (`pendingBots + pendingAde` no desktop; `pendingBots` no PWA) atualizado em tempo real.
- [ ] A tela **Decisões** (padrão `04-aprovacoes.html`) exibe as abas **Esperando você** e **Resolvidas hoje**, filtro por tipo (Tudo, Aprovações, Propostas, Chaves, Rascunhos), e agrupa cada cartão com origem (bot/rotina/sessão ADE), tempo decorrido e link "Abrir conversa".
- [ ] Todos os 6 tipos de item da VPS + aprovações/perguntas da ADE são decididos direto na tela Decisões, com `J`/`K` para navegar e `Ctrl+Enter` para confirmar o item focado.
- [ ] Aceitar uma `instruction_proposal` aplica a mudança de instruções uma única vez (com diff antes/depois visível) e sincroniza o estado na DM; proposta obsoleta exibe aviso claro e não sobrescreve.
- [ ] Aceitar uma `memory_proposal` grava o registro em `bot_memory` (global) ou `project_memory` (projeto) e dispara indexação.
- [ ] Se a VPS estiver offline, a tela Decisões no desktop continua mostrando e permitindo decidir aprovações pendentes da ADE local, com aviso discreto de VPS desconectada.
- [ ] UI em Solid, tokens, teclado completo, contraste AA, temas claro/escuro e i18n pt-BR/en.

## Testes obrigatórios

1. **Agregador `GET /api/v1/decisions`:** testa paginação estável por cursor, filtros (`state`, `kind`, `botId`, `projectId`), contagem exata `counts.pending` e ausência de segredos/argumentos brutos.
2. **Decisão de `memory_proposal` e `decision_draft`:** idempotência, conflito de versão (`409`), origem externa marcada e auditoria obrigatória.
3. **UI Decisões:** navegação por teclado (`J`/`K`, `Ctrl+Enter`), clique duplo desabilitado, sincronização via `decision.changed` e funcionamento parcial com VPS offline (apenas itens da ADE).

## Implementação

### [3.7.1] Schema de propostas de memória/rascunhos e endpoint unificado `GET /api/v1/decisions`
- **Escopo:** migração `0017_decisoes.sql`, stores/rotas de `memory_proposal` e `decision_draft`, agregador `GET /api/v1/decisions`, evento `decision.changed` e ferramentas `memory.propose` / `draft.create` no gateway.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0017_decisoes.sql`, `apps/bots-server/src/decisions/{store,aggregator,routes}.ts`, `apps/bots-server/src/decisions/decisions.test.ts`, `apps/bots-server/src/tools/catalog.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/decisions.ts`.
- **Dependências:** [3.4.2], [3.5.1].

### [3.7.2] Tela única Decisões (desktop + PWA) e contador unificado na sidebar
- **Escopo:** evoluir `ApprovalsPage.tsx` para `DecisionsPage.tsx` (seguindo `04-aprovacoes.html`), unificando itens da VPS e aprovações da ADE local; renderizar cartões específicos para aprovações, pedidos de chave, propostas de instrução (com diff antes/depois), propostas de rotina, propostas de memória e rascunhos; atalhos `J`/`K` e `Ctrl+Enter`; atualizar contador na sidebar e no PWA.
- **Arquivos tocados:** `apps/web/src/bots/{DecisionsPage,DecisionCard,ProposalDiffCard}.tsx`, `apps/web/src/bots/ApprovalsPage.tsx`, `apps/web/src/bots/Conversation.tsx`, `apps/web/src/pwa/Pwa.tsx`, `apps/web/src/shell/sidebar/Sidebar.tsx`, `apps/web/src/lib/bots/{decisions,api}.ts`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [3.7.1], [3.5.3].
