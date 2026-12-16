# UI ↔ bots-server e runner · M2

ADRs 0001, 0002, 0004 e 0005. Implementar os tipos em Effect Schema em `packages/contracts`, com validação nos dois extremos. A ADE tem [contrato próprio](ade-rpc.md). A versão 1 usa HTTPS e WSS na tailnet. O ingresso público de webhooks tem outro listener e nenhuma das rotas abaixo.

## Convenções da versão 1

- Prefixo HTTP `/api/v1`, JSON UTF-8, ids opacos UUID, datas ISO 8601 UTC, durações em ms. Campos opcionais são omitidos. Entrada desconhecida ou inválida falha antes de qualquer efeito. O servidor deriva dono e workspace da autenticação e verifica cada recurso e projeto.
- GET individual e PATCH retornam 200 com o objeto. Criação retorna 201, comando assíncrono 202 com `{runId}`, DELETE 204. Listas usam `?after=<cursor>&limit=50` (1–100), resposta `{items, nextCursor: string|null}`, ordem estável por data e id. Cursor opaco vinculado aos filtros.
- Mutações de negócio levam `Idempotency-Key` UUID. Chave por dispositivo e operação com o mesmo corpo retorna o resultado anterior, corpo diferente dá 409. Gravar entrada e chave na mesma transação. Emissão de credenciais não guarda resposta reproduzível. Recomeçar pareamento se a resposta se perder.
- Erro `{error:{code, requestId, retryAfterMs?}}`. 400 invalid_input, 401 unauthenticated, 403 forbidden, 404 not_found, 409 conflict, 410 expired, 429 rate_limited, 503 unavailable. Sem stack, valor rejeitado, URL privada ou texto do provedor. UI traduz o código. Respostas privadas usam Cache-Control no-store.
- GET /healthz fora do prefixo, apenas no ingresso privado, retorna 200 ou 503 com `{ready:boolean}`. Sem detalhes de infraestrutura.

## Conta e dispositivos · M2-02

| Operação | Entrada | Resposta |
|---|---|---|
| POST /session | email, password | cookie de sessão do dono e {memberId} |
| DELETE /session | sessão atual | 204 |
| POST /pairings | sessão do dono | {code, expiresAt}, QR local representa {version:1, origin, code} |
| POST /devices | code como string de oito dígitos, label, kind desktop ou pwa | {deviceId, token} uma vez |
| GET /devices | dono ou dispositivo | lista de {id, label, kind, lastSeenAt} |
| DELETE /devices/:id | dono ou dispositivo | encerra também canais e assinaturas |

Cookie HttpOnly, Secure e SameSite=Strict. Validar Origin em operações web e upgrade de navegador. Sem CORS aberto. Sessão web só administra pareamento e dispositivos. Dispositivos usam Authorization Bearer. Nunca enviar credencial na URL. PWA usa IndexedDB e desktop mantém transporte no processo nativo. A origem do QR exige confirmação antes do envio. Login limitado por origem e conta, código por origem e desafio, com erros uniformes. Revogação invalida tickets ainda pendentes.

## Bots, DM e execuções · M2-03 a M2-06

- Bot = {id, name, face:{color, accessory}, description, instructions, brain:{kind, model}, fallback?:{kind, model, authorized}, status}. kind = claude | acp | api. status = starting | idle | busy | waiting | stopped | failed. Sem dados de login. `fallback.authorized` é falso por padrão e só fica verdadeiro quando o dono autoriza explicitamente.
- GET /bots, GET /bots/:id, POST /bots e PATCH /bots/:id. Criação recebe campos editáveis, abre a DM no projeto Pessoal na mesma transação e retorna 201 com o Bot mais `{conversationId, projectId}`. Edição aceita subconjunto. Nome único por workspace (até 40 caracteres); repetição retorna 409 conflict sem efeito parcial. Servidor controla id e status. POST /bots/:id/start e /stop retornam o Bot atualizado (ou 503 unavailable se o provisionador estiver fora, mantendo a configuração salva). POST /bots/:id/login inicia fluxo do provedor com instruções efêmeras apenas para o dono, sem persistir código em DM.
- POST /bots/:id/dm com {projectId?} retorna {conversationId, projectId} existente (200) ou novo (201). Padrão Pessoal. GET /conversations/:id/messages aceita `?after=<cursor>&limit=50&parentId=` e lista {id, conversationId, parentId?, role, text, createdAt, runId?, source?, untrusted?}. role = owner | bot | tool. Dados externos carregam origem e marca untrusted.
- POST /conversations/:id/messages com {clientMessageId, text, parentId?, replyToRunId?} retorna 202 com {messageId, runId}. Deduplicar também por conversa e clientMessageId. GET /runs/:id retorna {id, conversationId, sessionId, state, lastSeq}. POST /runs/:id/interrupt é idempotente. Estados queued → running ↔ waiting → completed | failed | interrupted. Cancelamento também vale na fila.
- POST /messages/:id/feedback com {kind:correction|refusal, text?} retorna 201 com {id, proposalId?}. Em `correction`, `text` é obrigatório; em `refusal`, opcional. Mensagens externas/não confiáveis (`untrusted` ou `source` definido) gravam apenas o registro marcado como externo sem gerar `proposalId`; recusa nunca concede permissão. GET /proposals aceita `?botId=&projectId=&conversationId=&state=&after=<cursor>&limit=50` e lista `{items, nextCursor}`. GET /proposals/:id retorna {id, botId, projectId, conversationId, messageId, feedbackId, kind, before, after, version, state, createdAt, decidedAt?, runId?}, com `state = pending | accepted | rejected | obsolete`. POST /proposals/:id/decision recebe {version, decision:accept|reject}. Só aplica `after` quando aceita explicitamente e `version` ainda é a versão atual das instruções do bot (incrementando a versão uma única vez); se a versão mudou, marca como `obsolete` sem alterar as instruções e retorna 409 conflict. Repetir a mesma decisão (inclusive concorrentemente) é idempotente e retorna 200; decisão divergente ou conflito retorna 409 e exige recarga. Não há busca de memória sem escopo pelo cliente.

## Aprovações, Vault e conexões · M2-07 a M2-09

- GET /approvals?state=pending e GET /approvals/:id retornam {id, botId, projectId, runId, action, target, risk, cost?, expiresAt, state, version}. state = pending | approved | denied | expired | cancelled. POST /approvals/:id/decision recebe {version, decision:approve|deny, reason?}. Retorna cartão atualizado. Sem parâmetros substituíveis pelo cliente. Decisão concorrente divergente dá 409.
- GET /secrets lista {id, name, type, access, version, updatedAt}. access = {botIds, projectIds, allBots, ade}, listas vazias e flags falsas por padrão. Concessões são alternativas, sempre dentro do workspace e do projeto ativo para concessão de projeto. POST /secrets recebe {name, type, access, value}. PATCH /secrets/:id recebe {version, access?, name?, value?}. DELETE /secrets/:id revoga. Valor é somente de escrita na UI.
- POST /key-requests/:id/resolve recebe {secretId, access, version}. Conferir finalidade e autorização do dono. POST /ade/secrets/:id/lease é exclusivo do transporte nativo de dispositivo desktop pareado com concessão ADE. Resposta confidencial {value, version, expiresAt} só em memória nativa, sem redirecionamentos. POST /ade/uses sincroniza {items:[{id, secretId, purpose, usedAt}]} com deduplicação por dispositivo.
- GET /connections retorna {items, nextCursor:null} com um {provider, state, checkedAt} por provedor (github, cloudflare, anthropic, claude). POST /connections/:provider/check aceita {secretId?, botId?} e retorna o mesmo objeto individual. As duas consultas revalidam sem cache. state = ok | absent | invalid | missing_scope | unavailable. O PC compõe o estado local. Nenhuma rota aceita segredo de CI ou auth key.
- Para GitHub e Cloudflare, usar as finalidades github_master e cloudflare_master. Para Anthropic, reservar a api_key de nome ANTHROPIC_API_KEY para evitar enviar outra chave ao provedor. Sem secretId, preferir a primeira chave com concessão ADE ou, com botId, do bot ou de todos os bots. A concessão é conferida novamente sob bloqueio no Vault. Claude dispensa secretId e consulta o bot indicado ou o primeiro criado. Sem bot, retorna absent. Sem canal ativo, unavailable.
- A consulta do Claude usa quadros de controle {v:1, type:"claude.check", id} e {v:1, type:"claude.status", id, state} na instância autenticada, sem turno ou retomada. O runner executa somente `claude auth status --json`. O estado representa o login informado pela CLI, sem inferência.

## Push, uso e auditoria · M2-10 a M2-12

- GET /push/key retorna {publicKey}. POST /push/subscriptions com {endpoint, keys:{p256dh, auth}} retorna {id}. DELETE /push/subscriptions/:id só atua no próprio dispositivo. Payload {kind, conversationId, eventId} sem dados da conversa.
- GET /usage?from=&to=&botId=&after=&limit=50 retorna `{items, totals:{byBot, byCurrency, hasUnknownCost}, nextCursor}`. Cada item é `{botId, model, inputTokens, outputTokens, amount, currency}` agrupado por `(botId, model, currency)`, em ordem estável por `botId`, `model` e `currency` (`null` por último). `totals.byBot` lista `{botId, inputTokens, outputTokens, costs:[{currency, amount}], hasUnknownCost}` e `totals.byCurrency` lista `{currency, amount}` sobre todo o período filtrado, sem somar moedas distintas. Intervalo fechado no início e aberto no fim (`[from, to)`). Valor decimal em string e moeda ISO 4217, ambos `null` se desconhecidos (distinto de `"0"`). Somente leitura, sem teto de gastos.
- GET /audit aceita `from`, `to`, `botId`, `actorId`, `action`, `result`, `after` e `limit` (1–100) e retorna `{items, nextCursor}` em ordem decrescente estável por `createdAt` e `seq`. Item `{id, seq, actorType, actorId, botId?, action, target, purpose, result, createdAt, previousHash, hash}`. GET /audit/integrity retorna `{ok, checked, verifiedThrough, headSeq, firstInvalidSeq?, reason?}` via verificação da cadeia. Somente leitura: nenhum comando altera o histórico. Deploy e backup não têm rotas de dispositivo.

As telas 18 e 20 ficam em Ajustes › Histórico no desktop. A PWA da M2-10 não inclui essas telas. O desktop consulta as três rotas por `bots_api`. Os períodos de 7, 30 e 90 dias incluem hoje e usam a meia-noite local do dia seguinte como fim exclusivo. A galeria de desenvolvimento em `#/dev/history` usa dados fictícios nos dois temas.

## Eventos e recuperação

POST /events/tickets retorna {ticket, expiresAt}, uso único por dispositivo válido por 30 s. WSS /api/v1/events recebe primeiro quadro {type:"auth", ticket, afterSeq?} em até 5 s. Sem eventos antes da autenticação. Fechar com 4401 se inválido ou revogado. Reconectar com novo ticket e espera progressiva de 1 a 30 s.

Envelope {v:1, eventId, seq, type, at, data}. seq crescente por workspace, inteiro seguro. Persistir alterações duráveis e evento na mesma transação. Eventos repetidos são descartados pelo id. Em lacuna ou cursor vencido, servidor envia resync.required com {throughSeq}. Cliente assina a partir desse ponto, guarda eventos enquanto recarrega recursos e aplica versões mais novas. Deltas são transitórios, reconciliados com mensagens persistidas.

| Tipo | data |
|---|---|
| bot.changed | botId, status |
| message.created | conversationId, messageId, runId?, sessionId? |
| run.changed | conversationId, runId, sessionId, state |
| run.delta | conversationId, runId, sessionId, messageId, offset em bytes UTF-8, text |
| approval.changed, key-request.changed | id, runId, state |
| proposal.changed | id, runId?, conversationId?, botId?, state |
| connection.changed | provider, state |
| device.revoked | deviceId |

## Canal de máquina · M2-03 e M2-04

WS interno /api/machines/connect em rede isolada, inacessível por Serve e Funnel. Autenticação de instância em transporte protegido, independente do token do dono. Primeiro quadro hello {v:1, instanceId, credential, lastAck}. Servidor responde ready {v:1, botId, heartbeatMs}. Recusar versão divergente, credencial expirada ou identidade trocada. Nunca gravar hello.

Quadros {v:1, id, seq, type, runId, sessionId, payload}. Servidor envia session.start {projectId, instructions, brain, fallback?, resumeId?}, message {messageId, text}, interrupt {} e tool.result {callId, outcome, result?}. Runner envia delta {offset, text}, tool.request {callId, name, args}, usage {model, inputTokens, outputTokens}, done {resumeId?} e failed {code}. Ack cumulativo por sentido, heartbeat e retomada por último ack. Deduplicar efeitos por runId e callId. `brain.model` de `api` é `provedor/modelo` (`anthropic` ou `openai`, este para qualquer endpoint compatível) e de `acp` é `agente/modelo`, com o agente numa lista fechada do runner (`gemini`). `fallback` = {kind, model, authorized} é a reserva do bot: o runner só a usa se `authorized` for true e o cérebro principal falhar antes de produzir saída; reserva configurada e não autorizada termina em `failed {code: "reserve_unauthorized"}`. Chaves de API e ACP vêm só do Vault (M2-08), nunca deste canal nem do ambiente. Após perda de estado reconciliar com o servidor antes de retomar. O servidor infere bot e valida projeto, turno e autorização a cada chamada. Nenhum comando genérico de host ou leitura de master é admitido.

## Cofre no desktop (#179)

Na criação fora da DM, o cofre oferece somente os bots do roster e os projetos carregados na barra lateral. A lista local não garante que o projeto já exista na VPS. O servidor valida os IDs no workspace. Projetos ausentes no cliente não aparecem como opções. Nas concessões já salvas, o ID identifica um item sem nome disponível.

O cofre fica em Ajustes › Chaves (tela 06). A PWA da M2-10 mostra o aviso do pedido na DM e orienta a abrir o desktop. Só o desktop recebe o cliente do cofre. Revogar acessos envia PATCH com a versão e a lista completa vazia. Remover envia DELETE, que revoga a chave no servidor. O cartão associa o runId ao bot e ao projectId da DM. As concessões de bot e de projeto são alternativas. O cartão preserva as concessões existentes e exige confirmação para ampliá-las.
