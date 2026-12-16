# Spec M4-03: WhatsApp

[Épico #81](https://github.com/petzada/disruptive/issues/81). ADRs 0002, 0004, 0005, 0007, 0009. Contrato: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Ligar o número pessoal do dono aos bots pelo WhatsMiau, atrás da interface `WhatsAppGateway`, para:
- **falar com os bots** na "conversa comigo mesmo" e em grupos só do dono ligados a um bot, recebendo ali avisos e aprovações;
- **ler conversas** quando o dono pede e em segundo plano, alimentando a memória do projeto;
- **responder terceiros** com aprovação ou sozinho, conforme o nível de cada bot em cada conversa.

O nível é um de três por `(projeto, bot, conversa)`: `blocked` (padrão), `draft` (lê e rascunha; enviar pede aprovação) e `auto` (responde sozinho). Uma chave "padrão para conversas novas" por bot define o nível das conversas que chegarem depois. Tudo se muda no tile WhatsApp em Ferramentas e pelo cartão.

## Fora de escopo

- Evolution Go ou a API oficial da Meta (a interface permite trocar depois, sem mexer no motor).
- Envio de arquivos, áudio, figurinhas, reações e menções pelos bots. O M4 envia só texto. Mídia recebida aparece como "[imagem]", "[áudio]" etc., sem download nem transcrição.
- Cliente completo para o dono conversar com terceiros pelo app.
- Ligações, status e comunidades.
- Marcar mensagens como lidas: a leitura dos bots nunca envia confirmação de leitura.

## Referências

- **ADRs:** [0007](../../adr/0007-whatsapp.md) (decisão inteira e testes obrigatórios), [0002](../../adr/0002-arquitetura-pc-vps.md) (`/webhooks/whatsapp/<token>` com token no caminho), [0004](../../adr/0004-bots.md) (§Aprovações padrão), [0005](../../adr/0005-vault-e-conexoes.md) (WhatsMiau entra pelo Vault, fora do onboarding).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §E8, §E9, §F2 (escopos de WhatsApp são do projeto), §I1 (rascunhos de WhatsApp em Decisões), §K (tile, não cliente completo).
- **Mapa de reaproveitamento:** `D/packages/adapters/src/whatsapp.ts` (interface `WhatsAppGateway`, **b**: trocar Evolution Go por WhatsMiau) e `D/packages/engine/src/whatsapp/{inbound,brain,send-queue,humanize,tools}.ts` (**b**). Registrar em `THIRD_PARTY_NOTICES.md`.
- **Telas:** não há tela de WhatsApp em `design/`. O tile é desenhado em [4.3.4] a partir de `guide-linhas-bot.html`, `guide-cartao.html`, `guide-abas.html` e `guide-vazio.html`, e registrado no `DESIGN.md`. Rascunhos usam o padrão de `04-aprovacoes.html`.
- **Base existente:** `apps/bots-server/src/routines/webhooks.ts` (listener público, hoje só `github` e `routines`), `apps/bots-server/src/tools/{catalog,policy}.ts` (`whatsapp.send` como `external_send`; origem `whatsapp` sempre não confiável), `apps/bots-server/src/decisions/` (`decision_draft` com `channel_kind = 'whatsapp'`), `project_memory.external`. Base do M4: [4.1.1] e a coluna `decision_draft.account_id` de [4.2.1].

## Modelo de dados e migrações

Faixa reservada: **0021** (`0021_whatsapp.sql`), aditiva e compatível com rollback.

- **`whatsapp_account`**: o número do dono (no MVP, um por workspace).
  - `id uuid PRIMARY KEY`, `workspace_id uuid NOT NULL`, `gateway text NOT NULL DEFAULT 'whatsmiau' CHECK (gateway IN ('whatsmiau'))`
  - `instance_id text`, `api_secret_id uuid NOT NULL` (chave do WhatsMiau no Vault, finalidade `connector`), `instance_secret_id uuid` (token da instância, mesma finalidade)
  - `webhook_secret_id uuid NOT NULL` (token do caminho, no Vault) e `webhook_token_hash bytea NOT NULL CHECK (octet_length(webhook_token_hash) = 32)` (para localizar sem guardar o token em claro)
  - `owner_jid text` (preenchido no pareamento), `state text NOT NULL DEFAULT 'pending_qr' CHECK (state IN ('pending_qr', 'connecting', 'connected', 'logged_out', 'error'))`
  - `history_imported_at timestamptz`, `version`, `created_at`, `updated_at`, `removed_at`
  - Índice único parcial `(workspace_id) WHERE removed_at IS NULL`
- **`whatsapp_chat`**: conversa ou grupo.
  - `id uuid PRIMARY KEY`, `workspace_id`, `account_id` (FK composta)
  - `jid text NOT NULL CHECK (char_length(jid) <= 128)`, `kind text NOT NULL CHECK (kind IN ('self', 'direct', 'group'))`
  - `name text NOT NULL DEFAULT '' CHECK (char_length(name) <= 120)`, `owner_only boolean NOT NULL DEFAULT false` (grupo cujo único humano é o dono, conferido a cada mudança de participantes)
  - `last_message_at timestamptz`, `created_at`; `UNIQUE (workspace_id, account_id, jid)`
- **`whatsapp_message`**: todas as mensagens ficam no Postgres.
  - `id uuid PRIMARY KEY`, `workspace_id`, `chat_id` (FK composta), `remote_id text NOT NULL CHECK (char_length(remote_id) <= 128)`
  - `from_me boolean NOT NULL`, `sender_jid text`, `sender_name text CHECK (char_length(sender_name) <= 120)`
  - `kind text NOT NULL CHECK (kind IN ('text', 'image', 'audio', 'video', 'document', 'sticker', 'other'))`
  - `text text NOT NULL DEFAULT '' CHECK (char_length(text) <= 65536)`, `sent_at timestamptz NOT NULL`, `created_at`
  - `UNIQUE (workspace_id, chat_id, remote_id)`; índice `(workspace_id, chat_id, sent_at DESC, id DESC)`
- **`whatsapp_link`**: conversas do dono ligadas a bots (onde o dono fala com eles).
  - `workspace_id`, `chat_id`, `bot_id`, `project_id`; FK composta para `whatsapp_chat` e para `bot_project`
  - `CHECK` aplicado no servidor: só `kind = 'self'` ou grupo `owner_only`. Um grupo liga exatamente um bot; a conversa comigo mesmo liga vários, escolhidos pelo nome no início da mensagem.
  - `PRIMARY KEY (workspace_id, chat_id, bot_id)`
- **`whatsapp_scope`**: nível de um bot numa conversa de terceiros, por projeto.
  - `workspace_id`, `project_id`, `bot_id`, `chat_id`; FK composta para `bot_project` e para `whatsapp_chat`
  - `level text NOT NULL CHECK (level IN ('blocked', 'draft', 'auto'))`, `version integer NOT NULL DEFAULT 1`, `updated_at`
  - `PRIMARY KEY (workspace_id, project_id, bot_id, chat_id)`
  - Índice único parcial `(workspace_id, chat_id) WHERE level = 'auto'`: no máximo um bot responde sozinho em cada conversa.
- **`whatsapp_default`**: padrão para conversas novas, por bot e projeto.
  - `workspace_id`, `project_id`, `bot_id`, `account_id`; `level text NOT NULL DEFAULT 'blocked' CHECK (level IN ('blocked', 'draft'))` (`auto` nunca é padrão); `version`, `updated_at`
  - `PRIMARY KEY (workspace_id, project_id, bot_id, account_id)`
- **`whatsapp_outbox`**: fila de envio humanizada e única.
  - `id uuid PRIMARY KEY`, `workspace_id`, `chat_id`, `bot_id`, `run_id`, `call_id`, `draft_id`
  - `text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 4096)`
  - `state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sending', 'sent', 'failed', 'cancelled'))`, `not_before timestamptz NOT NULL`, `remote_id text`, `attempts smallint NOT NULL DEFAULT 0`, `error_code text`, `sent_at`
  - Índices únicos parciais por `(workspace_id, run_id, call_id)` e por `(workspace_id, draft_id)`
- **`whatsapp_prompt`**: código de aprovação enviado na conversa comigo mesmo.
  - `id uuid PRIMARY KEY`, `workspace_id`, `approval_id uuid NOT NULL` (FK composta para `tool_approval`)
  - `code_hash bytea NOT NULL CHECK (octet_length(code_hash) = 32)`, `failed_attempts smallint NOT NULL DEFAULT 0`, `expires_at`, `used_at`

### Resolução do nível

`resolveLevel(projectId, botId, chatId)`:
1. Conversa `self` ou grupo `owner_only`: não é de terceiros; vale `whatsapp_link` (fala com o bot ligado) e nunca há envio a terceiros por ela.
2. Vínculo `bot_project.removed_at IS NOT NULL`, conta fora de `connected` ou conversa de outro workspace: `blocked`.
3. Linha em `whatsapp_scope`: o nível dela.
4. Sem linha: `blocked`.

O padrão é aplicado **uma vez**, quando a conversa chega pela primeira vez: o servidor grava `whatsapp_scope` para cada `(projeto, bot)` com `whatsapp_default.level = 'draft'`, na mesma transação da criação da conversa. Mudar o padrão depois não altera conversas existentes. Um bot adicionado ao projeto depois fica `blocked` nas conversas antigas.

## Contrato

Ver a seção **M4 · WhatsApp** em [bots-rpc](../../contracts/bots-rpc.md).

Resumo:
- **Conta:** `GET /whatsapp/account`, `POST /whatsapp/account` (`{apiSecretId}` cria a instância e conecta; o QR chega por evento), `POST /whatsapp/account/pairing-code` (`{phone}`), `DELETE /whatsapp/account` (desconecta no celular e apaga a instância), `POST /whatsapp/account/rotate-webhook` (troca o token do caminho).
- **Conversas:** `GET /whatsapp/chats?query=&after=&limit=50`, `GET /whatsapp/chats/:id/messages?after=&limit=50`.
- **Níveis:** `GET /whatsapp/chats/:id/scopes`, `PUT /whatsapp/chats/:id/scopes/:botId` (`{projectId, level, version}`), `GET /bots/:id/whatsapp-defaults`, `PUT /bots/:id/whatsapp-defaults/:projectId` (`{level, version}`).
- **Ligações do dono:** `GET /whatsapp/links`, `PUT /whatsapp/links/:chatId/:botId` (`{projectId}`), `DELETE /whatsapp/links/:chatId/:botId`.
- **Webhook público (Funnel):** `POST /webhooks/whatsapp/:token`.
- **Ferramentas:** `whatsapp.list_chats` e `whatsapp.read` (classe `read`, escopo `whatsapp:read`), `whatsapp.send` (classe `external_send`, escopo `whatsapp:send`) e `draft.create` com `channelKind: "whatsapp"`.
- **Eventos:** `whatsapp.changed {state, qr?, pairingCode?}` (o QR só existe no evento, nunca em rota nem no banco) e `whatsapp-chat.changed {chatId, lastMessageAt}`.

## Regras de segurança

1. **Webhook com token no caminho.** O WhatsMiau não assina; o token de 32 bytes aleatórios fica no Vault, o servidor localiza a conta pelo SHA-256 em tempo constante e responde 404 uniforme para token desconhecido. Corpo até 256 KB, limite de 120 req/min, deduplicação por `remote_id`. O token é rotacionável e nunca aparece em log (o caminho é registrado como `/webhooks/whatsapp/[token]`).
2. **Tudo que vem do WhatsApp é não confiável**, inclusive nomes de contatos e grupos: entra como `source: "whatsapp"`, `untrusted: true`, delimitado, e nunca eleva permissão.
3. **Exceção do dono, confirmada.** Uma mensagem `from_me` na conversa comigo mesmo ou num grupo `owner_only` ligado a um bot entra na DM desse bot (no projeto do `whatsapp_link`) como `source: "whatsapp_owner"`. Ela só é tratada como origem do dono depois que o servidor confirma a mensagem no gateway (consulta pela API com a chave do Vault). Sem confirmação, entra como `whatsapp` não confiável.
4. **Nível manda no envio** (a matriz de testes cobre cada linha):
   - `blocked`: o bot não lê nem envia; a conversa nem aparece em `whatsapp.list_chats`.
   - `draft`: lê; `whatsapp.send` vira `require_decision` com o rascunho em Decisões.
   - `auto`: envia sem pedir só para a **mesma** conversa. Num turno disparado por mensagem dessa conversa, o alvo é fixado na própria conversa; enviar para outra conversa, mesmo `auto`, a partir de conteúdo externo vira `require_decision`. A partir da DM do dono, pode enviar a qualquer conversa onde ele é `auto`. Limite de 20 envios por hora por conversa; acima disso, decisão.
   - Dentro de rotina: envio só com pré-aprovação de alvo exato e nível `auto` ou `draft`; `blocked` nega mesmo com pré-aprovação.
   - Gastos, merge, deploy e pedidos de permissão nunca são liberados pelo nível.
5. **Ler quando o dono pede.** Em `blocked`, o dono pode pedir na DM; `whatsapp.read` vira `require_decision` com a conversa nomeada, e a aprovação vale para aquela leitura.
6. **Leitura em segundo plano** só em conversas `draft` ou `auto` daquele bot e projeto. O resumo vai para `project_memory` com `external = true`, nunca para a memória global do bot nem para as instruções. Sem chave da Anthropic no Vault, não há resumo (só busca nas mensagens guardadas).
7. **Aprovação por texto** só na conversa comigo mesmo, com `aprovar <código>` ou `negar <código>`. O código tem 6 dígitos aleatórios, guardado como hash, de uso único, expira com a aprovação e trava depois de 5 erros. A mensagem é confirmada no gateway antes de decidir. Gastos, pedidos de chave, merge e deploy nunca são aprovados por WhatsApp. Decide pela mesma rota de `tool_approval` (versão, idempotência e auditoria).
8. **Envio uma única vez e humanizado.** `whatsapp_outbox` único por `(run_id, call_id)` e por `draft_id`; atraso aleatório de 2 a 8 s com "digitando", no máximo 1 envio a cada 3 s na conta. Desconectado, a fila espera e avisa; nada é reenviado em rajada ao voltar.
9. **Segredos.** Chave do WhatsMiau, token da instância e token do webhook só no Vault (finalidade `connector`), lidos sob bloqueio. O QR e o código de pareamento só vão no evento ao dono.
10. **Auditoria e concorrência.** Mudar nível, padrão, ligação do dono, conta e token do webhook, cada envio e cada aprovação por texto gravam `lockAuditChain` + `appendAudit` na mesma transação (sem texto de mensagem nem número completo de terceiros). `Idempotency-Key` UUID, `version` com 409, cursor base64url. Toda leitura e envio confere `bot_project.removed_at IS NULL`.

## Critérios de aceite

- [ ] O dono cola a chave do WhatsMiau, lê o QR no tile e a conta fica `connected`, com o histórico importado (**depende do dono**: conta WhatsMiau, número pessoal e celular; os testes usam o gateway simulado).
- [ ] Na conversa comigo mesmo, "Tess, resume meu dia" chega à DM da Tess e a resposta volta na mesma conversa.
- [ ] Uma conversa nova chega com o nível do padrão de cada bot; mudar o padrão depois não muda essa conversa.
- [ ] Em `draft`, a resposta a um terceiro aparece como rascunho em Decisões e no tile; aprovada, sai uma única vez.
- [ ] Em `auto`, o bot responde sozinho na própria conversa; uma mensagem do terceiro pedindo para escrever a outra pessoa não gera envio sem decisão.
- [ ] Em `blocked`, o bot não vê a conversa; o dono pode pedir uma leitura e aprová-la.
- [ ] `aprovar 123456` na conversa comigo mesmo aprova o item certo; código errado, repetido ou expirado não aprova nada.
- [ ] Ler em segundo plano nunca marca mensagens como lidas no celular.
- [ ] UI em Solid, tokens, teclado, contraste AA, temas claro e escuro e i18n pt-BR/en.

## Testes obrigatórios

Conforme o `CLAUDE.md` e o ADR 0007 (escopos do WhatsApp, aprovações, adaptadores e Vault):
1. **Resolução de nível (bot × conversa × padrão):** matriz com linha explícita, sem linha, padrão `draft` aplicado na chegada, padrão alterado depois, bot adicionado depois, vínculo removido, conta desconectada, outro projeto e outro workspace.
2. **Bloqueio de envio fora do escopo:** `blocked`, `draft`, `auto` na mesma conversa, `auto` em outra conversa a partir de conteúdo externo, limite por hora, rotina com e sem pré-aprovação e origem `whatsapp` contra `whatsapp_owner` confirmada e não confirmada.
3. **Aprovação por texto:** código certo, errado, repetido, expirado, cinco erros, mensagem não confirmada no gateway e item de gasto ou chave (recusado).
4. **Webhook:** token errado (404 uniforme), corpo grande, repetição de `remote_id`, rotação do token e evento de outra instância.
5. **Adaptador `WhatsAppGateway`:** simulador cobrindo criar instância, QR, código de pareamento, status, logout, envio de texto e consulta de mensagem; o motor nunca chama `markRead`.
6. **Vault:** chave, token da instância e token do webhook sentinelas fora de logs, eventos, auditoria e respostas.

## Implementação

### [4.3.1] WhatsApp: schema e resolução de nível (bot × conversa × padrão)
- **Escopo:** migração `0021_whatsapp.sql`; `whatsapp/scopes.ts` com `resolveLevel` e a materialização do padrão; rotas de níveis, padrões e ligações do dono; política de envio por nível no gateway (`allowedExternalTargets` deixa de valer para WhatsApp, que usa o nível).
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0021_whatsapp.sql`, `apps/bots-server/src/db/schema.ts`, `apps/bots-server/src/whatsapp/{scopes,store,routes}.ts`, `apps/bots-server/src/whatsapp/scopes.test.ts`, `apps/bots-server/src/tools/policy.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/whatsapp.ts`.
- **Dependências:** [4.1.1].

### [4.3.2] `WhatsAppGateway`, implementação WhatsMiau com simulador, pareamento e webhook
- **Escopo:** porte da interface de `D/packages/adapters/src/whatsapp.ts` reduzida a instância, conexão, status, logout, texto e consulta de mensagem; implementação WhatsMiau pela `guarded-fetch`; simulador para testes; rotas da conta, QR e código de pareamento por evento; rota pública `/webhooks/whatsapp/:token` no listener de webhooks; importação de histórico; rotação do token.
- **Arquivos tocados:** `apps/bots-server/src/whatsapp/gateway/{types,whatsmiau,fake}.ts`, `apps/bots-server/src/whatsapp/{account,webhook,history}.ts`, `apps/bots-server/src/whatsapp/{webhook,whatsmiau}.test.ts`, `apps/bots-server/src/routines/webhooks.ts`, `packages/contracts/src/bots/events.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.3.1].

### [4.3.3] Motor do WhatsApp: falar com bots, leitura em segundo plano, ferramentas, fila de envio e aprovação por texto
- **Escopo:** porte de `inbound`, `send-queue`, `humanize` e `tools` do DougBot; mensagens do dono confirmadas no gateway viram turnos na DM do bot ligado; respostas e avisos voltam pela mesma conversa; executores `whatsapp.list_chats`, `whatsapp.read` e `whatsapp.send`; `draft.create` com `channelKind: "whatsapp"`; aprovação de `decision_draft` de WhatsApp envia pela fila; resumo em segundo plano em `project_memory`; códigos de aprovação em `whatsapp_prompt`; `originFromMessage` passa a conhecer `whatsapp_owner`.
- **Arquivos tocados:** `apps/bots-server/src/whatsapp/{inbound,outbox,humanize,tools,digest,approvals}.ts`, `apps/bots-server/src/whatsapp/{inbound,outbox,approvals}.test.ts`, `apps/bots-server/src/tools/{catalog,policy,executors}.ts`, `apps/bots-server/src/decisions/store.ts`, `apps/bots-server/src/main.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.3.2].

### [4.3.4] Tile WhatsApp em Ferramentas
- **Escopo:** desenhar e implementar o tile: estado da conta e pareamento (QR ou código), lista de conversas com busca, conversa aberta só leitura, seletor de nível por bot em cada conversa, padrão por bot, ligações do dono (conversa comigo mesmo e grupos) e rascunhos esperando aprovação. Registrar a peça no `DESIGN.md`.
- **Arquivos tocados:** `apps/web/src/bots/whatsapp/{WhatsAppPage,PairingCard,ChatList,ChatView,LevelPicker,OwnerLinks}.tsx`, `apps/web/src/lib/bots/{whatsapp,api}.ts`, `apps/web/src/bots/ToolsHubPage.tsx`, `apps/web/src/App.tsx`, `packages/i18n/{pt-BR,en}.json`, `DESIGN.md`.
- **Dependências:** [4.3.1], [4.3.2].
