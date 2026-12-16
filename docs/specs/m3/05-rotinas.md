# Spec M3-05: Rotinas

[Épico #75](https://github.com/petzada/disruptive/issues/75). ADRs 0002, 0004, 0005, 0009. Contrato: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Permitir que bots executem **rotinas** automáticas disparadas por **cron**, **eventos do GitHub**, **webhook genérico assinado** e (com gatilho reservado e desligado até o M4) **e-mail recebido**. Rotinas nascem na conversa por meio de um cartão de aprovação (ou pela tela de rotinas), são editáveis depois (tela `09-tarefas-agendadas`), rodam no contexto de um projeto e possuem **pré-aprovações explícitas**; qualquer ação fora das pré-aprovações pausa o passo e vai para **Decisões** ([M3-07](07-decisoes.md)).

## Fora de escopo

- **Integração real de e-mail (IMAP/SMTP e Gmail):** fica no **M4 (E4.2)**. No M3 o tipo de gatilho `email` existe no schema de forma conservadora, mas fica **desligado** (recusado com `503 unavailable` / desabilitado na UI com aviso "Disponível após configurar E-mail no M4") até o adaptador IMAP de E4.2 ser entregue.
- Entrega de saída de rotinas em canais com múltiplos bots ou WhatsApp (entram no M4; no M3 a rotina entrega na DM do bot no projeto dela).
- Rotinas rodando no PC local (rotinas de bots rodam exclusivamente na VPS).
- Ações pagas/gastos pré-aprovados sem decisão (gastar dinheiro continua exigindo aprovação do dono mesmo em rotina; ADR 0004 §Aprovações padrão).

## Referências

- **ADRs:** [0002](../../adr/0002-arquitetura-pc-vps.md) (§Planos — `/webhooks/*` via Funnel com assinatura verificada), [0004](../../adr/0004-bots.md) (§Rotinas, §Código, §Aprovações padrão, §Segurança), [0009](../../adr/0009-design-e-i18n.md).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §B11, §E3, §E4, §E9.
- **Mapa de reaproveitamento:** [`docs/08-mapa-reaproveitamento.md`](../../08-mapa-reaproveitamento.md) — `A/packages/engine/src/{cron,rrule}.ts`, `routines.ts` (reduzido), `routine-hooks.ts`, `A/packages/adapters/src/standard-webhooks.ts`, `git/github-events.ts`, `A/packages/engine/src/approval-rules.ts`. Registrar origem em `THIRD_PARTY_NOTICES.md` ao portar.
- **Telas:** `design/screens/09-tarefas-agendadas.html` e `09-tarefas-agendadas-estados.js` (abas: Todas, Falharam, Pausadas, Histórico; detalhe/edição da rotina).
- **Base existente (M2):** `apps/bots-server/src/tools/{gateway,policy}.ts` (`origin.kind = "routine"`), `apps/bots-server/src/approvals/` (`tool_approval`), ingresso público separado reservado para `/webhooks/*` no compose/Funnel (M2-01).

## Modelo de dados e migrações

Migração Postgres reservada (`bots-server`): **0015** (`0015_rotinas.sql`), aditiva e compatível com rollback.

- **`routine`**: definição persistida de uma rotina aprovada.
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `bot_id uuid NOT NULL`
  - `project_id uuid NOT NULL` — FK composta `(workspace_id, bot_id, project_id)` para `bot_project (workspace_id, bot_id, project_id) ON DELETE CASCADE`
  - `conversation_id uuid NOT NULL` — DM de entrega no projeto, FK composta para `conversation`
  - `name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120)`
  - `prompt text NOT NULL CHECK (char_length(btrim(prompt)) BETWEEN 1 AND 8000)` — instrução fixa executada a cada disparo
  - `trigger_kind text NOT NULL CHECK (trigger_kind IN ('cron', 'github', 'webhook', 'email'))`
  - `trigger_config jsonb NOT NULL` — validado por tipo:
    - `cron`: `{ expression, timezone }` (fuso IANA válido, ex.: `America/Sao_Paulo`; intervalo mínimo de 5 minutos)
    - `github`: `{ repo, events: string[], branchFilter? }` (`repo` deve existir em `project_repo`)
    - `webhook`: `{ hookId, secretId }` (segredo HMAC armazenado cifrado no Vault; nunca em texto claro na tabela)
    - `email`: reservado para M4 (recusado para ativação no M3)
  - `state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused'))`
  - `next_run_at timestamptz` — calculado para `cron`; nulo para event-driven ou pausada
  - `last_run_at timestamptz`
  - `last_run_status text CHECK (last_run_status IS NULL OR last_run_status IN ('succeeded', 'failed', 'waiting', 'cancelled'))`
  - `version integer NOT NULL DEFAULT 1 CHECK (version >= 1)`
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - `updated_at timestamptz NOT NULL DEFAULT now()`
  - `UNIQUE (workspace_id, id)`
- **`routine_preapproval`**: lista explícita de pré-aprovações concedidas à rotina pelo dono.
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `routine_id uuid NOT NULL` — FK composta `(workspace_id, routine_id)` para `routine (workspace_id, id) ON DELETE CASCADE`
  - `tool text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_.-]{0,63}$')`
  - `target_pattern text` — alvo opcional restrito (ex.: `owner/repo` exato; nunca `*` irrestrito para `merge`/`deploy`)
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - `UNIQUE (workspace_id, routine_id, tool, target_pattern)` (com `NULLS NOT DISTINCT`)
- **`routine_proposal`**: proposta de rotina nascida na conversa (via ferramenta `routine.propose`), pendente de decisão do dono (DM e Decisões [M3-07](07-decisoes.md)).
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `bot_id uuid NOT NULL`, `project_id uuid NOT NULL`, `conversation_id uuid NOT NULL`, `run_id uuid NOT NULL`
  - `draft jsonb NOT NULL` — `{ name, prompt, triggerKind, triggerConfig, preapprovals }`
  - `state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'rejected', 'expired'))`
  - `routine_id uuid` — preenchido ao aceitar
  - `version integer NOT NULL DEFAULT 1`
  - `created_at timestamptz NOT NULL DEFAULT now()`, `decided_at timestamptz`
- **`routine_run`**: histórico de execuções da rotina (liga `routine_id` ao `bot_turn.run_id`).
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `routine_id uuid NOT NULL` — FK composta para `routine`
  - `run_id uuid` — FK lógica para `bot_turn.run_id`
  - `trigger_source text NOT NULL CHECK (trigger_source IN ('cron', 'github', 'webhook', 'manual'))`
  - `delivery_id text` — identificador externo de deduplicação (ex.: `X-GitHub-Delivery` ou `webhook-id`)
  - `status text NOT NULL CHECK (status IN ('queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled'))`
  - `started_at timestamptz NOT NULL DEFAULT now()`, `finished_at timestamptz`
  - `error_code text`
  - `UNIQUE (workspace_id, routine_id, delivery_id)` (parcial `WHERE delivery_id IS NOT NULL`)
- **`webhook_endpoint`**: mapeamento do caminho público `/webhooks/routines/:hookId` e `/webhooks/github/:hookId` para `(workspace_id, routine_id, secret_id)` sem expor `routine_id` ou `workspace_id` na URL pública.

## Contrato

Ver seção **M3 · Rotinas** em [docs/contracts/bots-rpc.md](../../contracts/bots-rpc.md).

Resumo:
- **API privada (`/api/v1`):**
  - `GET /routines` (`?botId=&projectId=&state=&failedOnly=&after=&limit=50`)
  - `GET /routines/:id`, `POST /routines` (criação direta pelo dono na tela 09), `PATCH /routines/:id` (exige `version`, edita `name`, `prompt`, `triggerConfig`, `preapprovals`, `state`), `DELETE /routines/:id`
  - `POST /routines/:id/run` (execução manual sob demanda pelo dono)
  - `GET /routines/:id/runs` (`?after=&limit=50`)
  - `POST /routines/:id/rotate-webhook-secret` (gera novo segredo no Vault e retorna uma única vez)
  - `GET /routine-proposals`, `POST /routine-proposals/:id/decision` (`{ version, decision: "accept" | "reject", overrides? }`)
- **Ingresso público separado (Tailscale Funnel, listener de webhooks):**
  - `POST /webhooks/github/:hookId` — verifica assinatura `X-Hub-Signature-256` (HMAC-SHA-256 em tempo constante usando segredo do Vault), deduplica por `X-GitHub-Delivery` e valida `repository.full_name` contra `trigger_config.repo`.
  - `POST /webhooks/routines/:hookId` — verifica assinatura no padrão **Standard Webhooks** (`webhook-id`, `webhook-timestamp` com janela de ±5 min contra replay, `webhook-signature` HMAC-SHA-256) e deduplica por `webhook-id`.
  - Qualquer outra rota no listener público continua retornando `404` sem detalhes.
- **Ferramenta no gateway:** `routine.propose` (`toolClass: "sensitive"` / cria `routine_proposal` pendente — um bot **nunca** cria nem ativa uma rotina sem aprovação explícita do dono).

## Regras de segurança

1. **Conteúdo de webhook e GitHub é sempre `untrusted: true`:** o payload recebido em `/webhooks/*` é sanitizado (limite de 64 KB, JSON válido) e entregue ao turno da rotina marcado como `source: "webhook"` ou `"github"` e `untrusted: true` (delimitado como dado externo, nunca como instrução).
2. **Isolamento entre `prompt` da rotina e payload externo:** a instrução confiável (`routine.prompt`) definida/aprovada pelo dono é separada do payload externo. **Atenção crítica de política:**
   - pré-aprovações de rotina (`routine_preapproval`) valem para ações determinísticas previstas pela rotina (`origin.kind = "routine"`), mas **conteúdo externo (`untrusted`) nunca pode alterar o destino de uma ação sensível, elevar permissão ou acionar `spend`**.
   - para `git.merge_pr` e `deploy.trigger`: só executam sem pedir dentro de rotina quando **todas** as condições são verdadeiras simultaneamente: (a) o bot possui `allow_merge`/`allow_deploy = true` ([M3-01](01-proxy-git.md)), (b) a rotina tem pré-aprovação explícita para aquela ferramenta e alvo exato (`owner/repo`), e (c) o disparo não viola regra de alvo fixo. Caso contrário, cai em `require_decision` (Decisões).
3. **Nenhuma criação ou edição silenciosa de rotina:** um bot só pode chamar `routine.propose`, que gera uma proposta pendente; alterar pré-aprovações sempre exige ação explícita do dono via API autenticada.
4. **Proteção anti-rajada e anti-abuso:**
   - cron com intervalo mínimo de 5 minutos;
   - disparos perdidos (VPS fora ou reiniciada) executam **no máximo uma vez** ao voltar, nunca em rajada (regra explícita da tela `09-tarefas-agendadas.html`);
   - rate limit por `hookId` e por IP no listener público (ex.: 30 req/min);
   - no máximo 1 `routine_run` ativo por `routine_id` ao mesmo tempo (disparos concorrentes entram em coalescência ou fila limitada).
5. **Segredos de webhook no Vault:** a chave de verificação HMAC de cada webhook é gerada no servidor (32 bytes aleatórios) e guardada cifrada no Vault, nunca exposta em `GET /routines` nem em logs.
6. **Auditoria completa:** criação/edição/pausa/remoção de rotina, aprovação/rejeição de proposta, cada disparo (sucesso ou falha de assinatura) e cada uso de pré-aprovação são gravados na cadeia de auditoria (`routine.*`).

## Critérios de aceite

- [ ] Pedir na conversa para um bot criar uma rotina gera um cartão `routine_proposal` com gatilho, descrição do que faz, onde entrega e pré-aprovações propostas; nada agenda antes de o dono aprovar.
- [ ] Ao aprovar a proposta (na DM ou em Decisões), a rotina aparece na tela **Rotinas** (`09-tarefas-agendadas`) e agenda o próximo disparo (`cron`) ou exibe a URL/segredo do webhook uma única vez.
- [ ] A tela **Rotinas** exibe as abas **Todas**, **Falharam**, **Pausadas** e **Histórico**, permite criar, editar, pausar/retomar, rodar agora e excluir, além de gerenciar pré-aprovações.
- [ ] Um disparo `cron` executa o turno no contexto do projeto da rotina; se a VPS ficou fora por 3 ciclos, roda apenas 1 vez ao voltar.
- [ ] Um webhook GitHub ou genérico com assinatura inválida, timestamp expirado (> 5 min) ou `delivery_id` repetido é recusado/deduplicado sem criar turno duplicado.
- [ ] Dentro de uma rotina, uma ação pré-aprovada executa sem interromper; uma ação fora das pré-aprovações pausa o turno e aparece em **Decisões** com o contexto "rotina <nome> · sem você olhando" (tela `04-aprovacoes`).
- [ ] O gatilho `email` aparece claramente marcado como indisponível até o M4 e é recusado pelo servidor caso enviado.
- [ ] UI em Solid, tokens, teclado, contraste AA, temas claro/escuro e i18n pt-BR/en.

## Testes obrigatórios

1. **Verificação de webhooks:** assinatura HMAC válida/inválida (`X-Hub-Signature-256` e Standard Webhooks), replay de timestamp (> 5 min), deduplicação por `delivery_id`, limite de payload (64 KB) e rejeição de `repo` divergente.
2. **Motor de pré-aprovações no gateway:** matriz cobrindo rotina com pré-aprovação, ação fora da pré-aprovação (retida em `tool_approval`), `spend` (sempre retido mesmo se tentarem pré-aprovar), `merge`/`deploy` com e sem flag no bot + alvo exato, e tentativa de elevação por payload externo `untrusted`.
3. **Scheduler cron:** cálculo de `next_run_at` com fuso horário, intervalo mínimo de 5 min, recuperação sem rajada após downtime e ausência de execução duplicada sob concorrência.

## Implementação

### [3.5.1] Schema de rotinas, propostas e motor de pré-aprovações no gateway
- **Escopo:** migração `0015_rotinas.sql`, CRUD `/api/v1/routines` e `/api/v1/routine-proposals`, ferramenta `routine.propose` no gateway, extensão de `evaluateToolPolicy` para `routine_preapproval` (portando lógica de `approval-rules.ts` do `agentes.chat`). Registrar porte em `THIRD_PARTY_NOTICES.md`.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0015_rotinas.sql`, `apps/bots-server/src/routines/{store,proposals,preapprovals,routes}.ts`, `apps/bots-server/src/tools/{catalog,policy,gateway}.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/routines.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [3.1.1], [3.4.1].

### [3.5.2] Scheduler cron e receptor público `/webhooks/*` (GitHub e Standard Webhooks)
- **Escopo:** portar `cron.ts`, `rrule.ts`, `standard-webhooks.ts` e `github-events.ts` do `agentes.chat`; implementar scheduler com coalescência (sem rajada), listener público dedicado para `/webhooks/github/:hookId` e `/webhooks/routines/:hookId` com verificação HMAC via Vault e deduplicação.
- **Arquivos tocados:** `apps/bots-server/src/routines/{cron,scheduler,webhooks,github-events}.ts`, `apps/bots-server/src/routines/{scheduler,webhooks}.test.ts`, `apps/bots-server/src/main.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [3.5.1].

### [3.5.3] Tela de Rotinas (tela 09) e cartão de proposta de rotina na conversa
- **Escopo:** implementar página `RoutinesPage.tsx` (abas Todas, Falharam, Pausadas, Histórico; criar/editar rotina, pré-aprovações, pausar, rodar agora, copiar URL/rotacionar segredo de webhook) e cartão `RoutineProposalCard.tsx` na DM do bot.
- **Arquivos tocados:** `apps/web/src/bots/{RoutinesPage,RoutineEditor,RoutineProposalCard}.tsx`, `apps/web/src/bots/Conversation.tsx`, `apps/web/src/lib/bots/{routines,api}.ts`, `apps/web/src/App.tsx`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [3.5.1], [3.5.2].
