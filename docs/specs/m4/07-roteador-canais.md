# Spec M4-07: Roteador Jev e canais com vários bots

[Épico #85](https://github.com/petzada/disruptive/issues/85). ADRs 0004, 0005, 0009. Contrato: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Criar **canais** dentro de um projeto de bots: o dono e alguns bots, sem líder obrigatório, com threads a partir de mensagens (tela 07). Uma mensagem com `@bot` chama os bots mencionados. Uma mensagem sem `@` vai ao **roteador**, que escolhe até 4 bots para responder, ou nenhum. O roteador tenta o Jev (TypeSafe), depois o Haiku 5.5 por API e, por fim, regras (só `@` e nome). Ele só escolhe quem fala: nunca concede permissão.

## Fora de escopo

- Memória própria do canal (no M4 o canal usa a memória do projeto e a de cada bot; ver Decisões reversíveis).
- Canais com outras pessoas (o MVP tem um membro humano) e canais entre projetos.
- Bot líder, delegação automática de tarefas entre bots e planejamento do roteador (`router-plan` não entra).
- Canais no WhatsApp (o WhatsApp liga conversas a um bot, [M4-03](03-whatsapp.md)).
- Entrega de rotina num canal (continua na DM do bot; pode virar opção depois).

## Referências

- **ADRs:** [0004](../../adr/0004-bots.md) (§Conversa: "Escolhe até 4 bots ou nenhum, como o agentes.chat. Nunca concede permissão"), [0005](../../adr/0005-vault-e-conexoes.md) (chaves no Vault).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §E1 (canais e roteador), §F3 e §F5 (canais no projeto e na sidebar), §H (roteador: Jev com chave no Vault, Haiku 5.5 de reserva e regras).
- **Mapa de reaproveitamento:** `A/packages/engine/src/router-jev.ts` e `jev-key.ts` (**a**: perguntas por candidato, escolha com "nenhum", estados da chave `off`/`ok`/`invalid`/`no_credit`), `A/packages/engine/src/router.ts` (**b**: `selectAgents`, `routeChain`; sem `router-plan`), a reserva por modelo pequeno de `A/packages/engine/src/judge.ts`, e `A/packages/engine/src/channels.ts` (**b**). Registrar em `THIRD_PARTY_NOTICES.md`.
- **Telas:** `design/screens/07-canal.html` e `07-canal-estados.js` (estados vazio, loop-pausado, aprovacao, bot-desligado, varios-escrevendo) e o registro da tela 07 no `DESIGN.md` (bots respondem quando mencionados; "lê tudo" por membro; pausa depois de 6 trocas seguidas entre bots).
- **Base existente:** `conversation` (0004: `kind IN ('dm')`, `bot_id NOT NULL`, único por `(workspace_id, bot_id, project_id)`), `message` (`parent_id` para threads, `source`, `untrusted`), `bot_session` e `bot_turn` (por conversa), `apps/bots-server/src/sessions/{coordinator,queue}.ts`, `apps/bots-server/src/bots/bridge.ts`, `apps/bots-server/src/usage/`, `apps/bots-server/src/vault/resolve.ts`.

## Modelo de dados e migrações

Faixa reservada: **0024** (`0024_canais.sql`), aditiva e compatível com rollback (só relaxa restrições e cria tabelas).

- **`conversation`** passa a aceitar canais:
  - `kind` alargado para `IN ('dm', 'channel')`;
  - `bot_id` deixa de ser `NOT NULL`; nova coluna `channel_id uuid`;
  - `CHECK ((kind = 'dm' AND bot_id IS NOT NULL AND channel_id IS NULL) OR (kind = 'channel' AND bot_id IS NULL AND channel_id IS NOT NULL))`;
  - a FK composta para `bot_project` continua (com `bot_id` nulo ela não se aplica, pelo `MATCH SIMPLE`); o único de DM continua valendo, porque nulos são distintos.
  - A [4.7.1] confere que as consultas existentes de DM filtram por `bot_id` ou `kind = 'dm'` e ajusta as que não filtram, para a imagem anterior e a atual ignorarem conversas de canal.
- **`message`** ganha `author_bot_id uuid` (anulável): quem escreveu, quando `role = 'bot'` num canal.
- **`channel`**:
  - `id uuid PRIMARY KEY`, `workspace_id`, `project_id` (FK composta para `project`), `conversation_id uuid NOT NULL` (FK composta para `conversation`, único)
  - `name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60)`, `topic text NOT NULL DEFAULT '' CHECK (char_length(topic) <= 300)`
  - `paused_at timestamptz`, `bot_streak smallint NOT NULL DEFAULT 0` (trocas seguidas entre bots sem o dono)
  - `archived_at`, `version integer NOT NULL DEFAULT 1`, `created_at`, `updated_at`
  - Índice único parcial `(workspace_id, project_id, lower(name)) WHERE archived_at IS NULL`
- **`channel_member`**:
  - `workspace_id`, `channel_id`, `bot_id`, `project_id`; FK composta para `channel` e para `bot_project`
  - `reads_all boolean NOT NULL DEFAULT false`, `added_at`, `removed_at`
  - `PRIMARY KEY (workspace_id, channel_id, bot_id)`
- **`router_decision`**: por que cada bot foi chamado.
  - `id uuid PRIMARY KEY`, `workspace_id`, `channel_id`, `message_id` (FK composta)
  - `strategy text NOT NULL CHECK (strategy IN ('mention', 'jev', 'haiku', 'rules'))`
  - `bot_ids uuid[] NOT NULL CHECK (cardinality(bot_ids) <= 4)`, `latency_ms integer`, `input_tokens integer`, `output_tokens integer`, `error_code text`, `created_at`
  - `UNIQUE (workspace_id, message_id)`

## Contrato

Ver a seção **M4 · Canais e roteador** em [bots-rpc](../../contracts/bots-rpc.md).

Resumo:
- `GET /projects/:projectId/channels`, `POST /projects/:projectId/channels` (`{name, topic?, members: [{botId, readsAll?}]}`, devolve o canal com `conversationId`), `GET /channels/:id`, `PATCH /channels/:id` (`{version, name?, topic?}`), `POST /channels/:id/archive`, `PUT /channels/:id/members/:botId` (`{readsAll}`), `DELETE /channels/:id/members/:botId`, `POST /channels/:id/resume` (tira a pausa do freio).
- Mensagens e execuções reaproveitam `GET/POST /conversations/:id/messages`, `GET /runs/:id` e `POST /runs/:id/interrupt`. Num canal, a resposta de `POST /conversations/:id/messages` traz `{messageId, runIds: string[], routing: {strategy, botIds}}`.
- `GET /channels/:id/routing/:messageId` mostra a decisão do roteador.
- `GET /router/status` → `{jev: "off" | "ok" | "invalid" | "no_credit", haiku: "off" | "ok" | "invalid"}`.
- Eventos: `channel.changed {channelId, projectId, pausedAt?, archived?}` e `router.decided {channelId, messageId, strategy, botIds}`; `message.created` e `run.*` valem para canais como para DMs.

## Regras de segurança

1. **O roteador só escolhe.** A saída é filtrada para membros ativos do canal (`channel_member.removed_at IS NULL` e `bot_project.removed_at IS NULL`), no máximo 4. Ele não chama ferramenta, não muda escopo e não cria aprovação. Cada bot chamado roda com as próprias permissões no projeto do canal.
2. **Origem conservadora.** A mensagem do dono no canal é origem do dono. A mensagem de um bot que chama outro bot leva a origem do turno que a produziu: se esse turno era externo, o turno do segundo bot também é. Conteúdo externo citado num canal continua não confiável.
3. **Freio de trocas.** Depois de 6 mensagens seguidas de bots sem mensagem do dono no canal (ou na thread), o canal pausa (`paused_at`), novas chamadas entre bots não abrem turno e a tela mostra "pausado: continuar?". Só o dono retoma.
4. **Chaves no Vault.** `TYPESAFE_API_KEY` (finalidade `connector`) e `ANTHROPIC_API_KEY` (a chave reservada do contrato) são lidas pelo servidor com o novo chamador `service` do `vaultResolver`, restrito a esses dois nomes, sob bloqueio e com auditoria do uso. Nunca entram em log, evento, prompt de bot ou resposta.
5. **Saída protegida.** Chamadas ao Jev e à API da Anthropic passam pela `guarded-fetch` ([4.1.1]). Prazo de 3 s para o Jev e 5 s para o Haiku; erro ou prazo passa para o próximo passo. A resposta do modelo é validada como JSON com ids da lista de candidatos; qualquer outra coisa é descartada.
6. **Dados mínimos ao roteador.** Vão as últimas 20 mensagens do canal (cada uma cortada em 1000 caracteres), nome e descrição de cada candidato. Nada de memória, segredos ou instruções dos bots.
7. **Contexto por membro.** Um membro com `reads_all` recebe as últimas 50 mensagens do canal; sem `reads_all`, só a mensagem que o chamou e a cadeia da thread dela.
8. **Auditoria e concorrência.** Criar, renomear, arquivar canal, mudar membros, retomar depois do freio gravam `lockAuditChain` + `appendAudit` na mesma transação. `Idempotency-Key` UUID nas mutações, `clientMessageId` nas mensagens, `version` com 409 e cursor base64url.

## Critérios de aceite

- [ ] O dono cria um canal no projeto com dois bots; o canal aparece na sidebar, sob os bots do projeto.
- [ ] `@Tess revisa isso` chama só a Tess; uma mensagem sem `@` chama os bots que o roteador escolher (até 4) ou nenhum, e a tela mostra por que cada um foi chamado.
- [ ] Sem chave do Jev, o roteador usa o Haiku; sem as duas chaves, só as regras (`@` e nome), e a mensagem sem menção mostra "ninguém foi chamado" com a dica de mencionar (**depende do dono** para Jev e Haiku reais; os testes usam simuladores).
- [ ] Depois de 6 trocas entre bots sem o dono, o canal pausa e só volta com "continuar".
- [ ] Respostas em thread ficam na thread, e várias respostas ao mesmo tempo aparecem como "vários escrevendo".
- [ ] Um bot fora do projeto ou desvinculado nunca é escolhido.
- [ ] Uma aprovação pedida num canal aparece em Decisões com "Abrir conversa" levando ao canal.
- [ ] UI em Solid, tokens, teclado, contraste AA, temas claro e escuro e i18n pt-BR/en.

## Testes obrigatórios

Conforme o `CLAUDE.md` (permissões, fila de mensagens e adaptadores):
1. **Roteador:** cadeia Jev → Haiku → regras com simuladores (sucesso, erro, prazo, chave inválida, sem crédito, JSON inválido, id fora dos candidatos), limite de 4, "nenhum" e menções explícitas pulando o roteador.
2. **Permissões no canal:** o roteador nunca muda o resultado do gateway; origem externa propagada de bot para bot; membro removido e vínculo removido.
3. **Fila e freio:** várias respostas em paralelo sem duplicar turnos (deduplicação por mensagem e bot), contagem de trocas, pausa, retomada e reinício do servidor no meio.
4. **Schema:** a imagem atual lista DMs sem conversas de canal; `CHECK` de `kind` com `bot_id` e `channel_id`.

## Implementação

### [4.7.1] Canais com vários bots: schema, mensagens, turnos por membro e freio de trocas
- **Escopo:** migração `0024_canais.sql`; store e rotas de canais e membros; mensagens do canal pela rota de conversas com menções (`@nome`) resolvidas no servidor; um turno por bot chamado (sessão por canal e bot); contexto por `reads_all`; freio de 6 trocas; eventos `channel.changed`; ajuste das consultas de DM; escopo do gateway (`verifyRunScope`) aceitando membro de canal ativo. Nesta issue a mensagem sem `@` usa só as regras.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0024_canais.sql`, `apps/bots-server/src/db/schema.ts`, `apps/bots-server/src/channels/{store,routes,mentions,brake}.ts`, `apps/bots-server/src/channels/{store,brake}.test.ts`, `apps/bots-server/src/bots/{routes,bridge}.ts`, `apps/bots-server/src/sessions/{coordinator,queue}.ts`, `apps/bots-server/src/tools/gateway.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/{channels,events}.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** M3 fechado.

### [4.7.2] Roteador: Jev, Haiku 5.5 de reserva e regras
- **Escopo:** porte de `router-jev.ts`, `jev-key.ts` e de `selectAgents`/`routeChain` de `router.ts`; reserva por Haiku 5.5 com saída JSON validada; regras; chamador `service` no `vaultResolver`; `router_decision`; `GET /router/status` e `GET /channels/:id/routing/:messageId`; evento `router.decided`.
- **Arquivos tocados:** `apps/bots-server/src/router/{chain,jev,haiku,rules,key}.ts`, `apps/bots-server/src/router/chain.test.ts`, `apps/bots-server/src/vault/resolve.ts`, `apps/bots-server/src/channels/routes.ts`, `apps/bots-server/src/main.ts`, `packages/contracts/src/bots/{channels,events}.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.7.1], [4.1.1].

### [4.7.3] UI de canais (tela 07) e seção de canais na sidebar
- **Escopo:** tela do canal (mensagens com autor, threads, "vários escrevendo", aviso de pausa com "continuar", bot desligado, aprovação no canal), menções com `@` no composer, "por que foi chamado" em cada resposta, criar canal e gerenciar membros com "lê tudo", canais na sidebar abaixo dos bots de cada projeto, e o estado do roteador em Ajustes › Modelos de serviço.
- **Arquivos tocados:** `apps/web/src/bots/channels/{ChannelPage,ChannelComposer,MembersSheet,RoutingInfo,NewChannelDialog}.tsx`, `apps/web/src/shell/sidebar/Sidebar.tsx`, `apps/web/src/lib/bots/{channels,api}.ts`, `apps/web/src/settings/AgentsSection.tsx`, `apps/web/src/App.tsx`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [4.7.1].
