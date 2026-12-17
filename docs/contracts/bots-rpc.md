# UI ↔ bots-server e runner · M2, M3 e M4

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
| project.changed | projectId, archived? (M3) |
| handoff.created | handoffId, botId, projectId, conversationId, messageId (M3) |
| ade-suggestion.created | id, botId, projectId, conversationId, kind, repo, prNumber? (M3) |
| routine.changed | routineId, state, lastRunStatus? (M3) |
| board.changed | projectId, taskId?, columnId? (M3) |
| decision.changed | kind, id, state, pendingCount (M3) |

## Canal de máquina · M2-03 e M2-04

WS interno /api/machines/connect em rede isolada, inacessível por Serve e Funnel. Autenticação de instância em transporte protegido, independente do token do dono. Primeiro quadro hello {v:1, instanceId, credential, lastAck}. Servidor responde ready {v:1, botId, heartbeatMs}. Recusar versão divergente, credencial expirada ou identidade trocada. Nunca gravar hello.

Quadros {v:1, id, seq, type, runId, sessionId, payload}. Servidor envia session.start {projectId, instructions, brain, fallback?, resumeId?}, message {messageId, text}, interrupt {} e tool.result {callId, outcome, result?}. Runner envia delta {offset, text}, tool.request {callId, name, args}, usage {model, inputTokens, outputTokens}, done {resumeId?} e failed {code}. Ack cumulativo por sentido, heartbeat e retomada por último ack. Deduplicar efeitos por runId e callId. `brain.model` de `api` é `provedor/modelo` (`anthropic` ou `openai`, este para qualquer endpoint compatível) e de `acp` é `agente/modelo`, com o agente numa lista fechada do runner (`gemini`). `fallback` = {kind, model, authorized} é a reserva do bot: o runner só a usa se `authorized` for true e o cérebro principal falhar antes de produzir saída; reserva configurada e não autorizada termina em `failed {code: "reserve_unauthorized"}`. Chaves de API e ACP vêm só do Vault (M2-08), nunca deste canal nem do ambiente. Após perda de estado reconciliar com o servidor antes de retomar. O servidor infere bot e valida projeto, turno e autorização a cada chamada. Nenhum comando genérico de host ou leitura de master é admitido.

## Cofre no desktop (#179)

Na criação fora da DM, o cofre oferece somente os bots do roster e os projetos carregados na barra lateral. A lista local não garante que o projeto já exista na VPS. O servidor valida os IDs no workspace. Projetos ausentes no cliente não aparecem como opções. Nas concessões já salvas, o ID identifica um item sem nome disponível.

O cofre fica em Ajustes › Chaves (tela 06). A PWA da M2-10 mostra o aviso do pedido na DM e orienta a abrir o desktop. Só o desktop recebe o cliente do cofre. Revogar acessos envia PATCH com a versão e a lista completa vazia. Remover envia DELETE, que revoga a chave no servidor. O cartão associa o runId ao bot e ao projectId da DM. As concessões de bot e de projeto são alternativas. O cartão preserva as concessões existentes e exige confirmação para ampliá-las.

## Proxy de git e permissões · M3 (M3-01)

- `GET /projects/:projectId/repos` lista `{id, repo, defaultBranch?, createdAt}`. `POST /projects/:projectId/repos` recebe `{repo}` (normalizado `owner/name` minúsculo) e retorna 201 (409 em duplicata). `DELETE /projects/:projectId/repos/:repoId` retorna 204.
- `GET /bots/:id/permissions` e `PATCH /bots/:id/permissions` gerenciam `{gitRead, gitWrite, allowMerge, allowDeploy, updatedAt}`. Todos iniciam `false`; `gitWrite: true` exige `gitRead: true`. Alterações exigem `Idempotency-Key` e gravam auditoria.
- **Listener interno do proxy de git** (rede isolada dos containers, inacessível por Serve e Funnel): `GET /git/:owner/:repo/info/refs`, `POST /git/:owner/:repo/git-upload-pack` e `POST /git/:owner/:repo/git-receive-pack`. Autenticação HTTP Basic `x-disruptive:<hmac>` com credencial HMAC-SHA-256 de até 6 h vinculada a `(instanceId, botId, projectId)`, revogável. O servidor resolve o token do GitHub via `vaultResolver.resolveForProxy(..., "github_master")`, bloqueia repositórios fora de `project_repo` (403) e inspeciona o packfile de `git-receive-pack` bloqueando branch padrão, tags e force-push.
- Ferramentas no gateway: `git.open_pr` cria/atualiza PR no servidor via Vault sem expor token ao runner; `git.merge_pr` e `deploy.trigger` só deixam de ser bloqueados quando `allowMerge`/`allowDeploy` está ativo no bot — pedem aprovação em chat normal e rodam sem pedir apenas em rotina pré-aprovada com alvo exato e origem confiável.

## Passar caso e Abrir na ADE · M3 (M3-02 e M3-03)

- `POST /handoffs` recebe `{botId, projectId, sourceThreadId, clientMessageId, repo?, branch?, commitSha?, summary:{objective, done, remaining, notes?}, files:[{path, kind:"repo_ref"|"snippet", excerpt?, sha256?}]}` (com `Idempotency-Key`) e retorna 202 `{handoffId, conversationId, messageId, runId}`. `GET /handoffs/:id` retorna o caso gravado. Valida `bot_project`, rejeita caminhos fora do padrão relativo ou arquivos secretos e nunca aceita transcrição completa por padrão.
- `GET /conversations/:id/suggestions` lista cartões "Abrir na ADE" `{id, botId, projectId, conversationId, messageId?, kind:"pr"|"branch"|"task", repo, prNumber?, branch?, baseBranch?, title, summary, url?, openedAt?, createdAt}`. `POST /ade-suggestions/:id/opened` marca `openedAt` de forma idempotente (200).
- Ferramenta no gateway: `ade.suggest_open` grava `ade_suggestion` após validar `repo` em `project_repo`, `branch` sem prefixo `-` e `url` em `https://github.com/`; emite `ade-suggestion.created`. Nunca executa comando no PC.

## Projetos de bots · M3 (M3-04)

- `GET /projects?includeArchived=false` lista `{id, name, description, context, personal, botIds, repos, archivedAt?, updatedAt}` ordenados por nome A→Z com `personal: true` sempre por último. `POST /projects` cria projeto nomeado (201; 409 se nome duplicado). `GET /projects/:id`, `PATCH /projects/:id`, `POST /projects/:id/archive` e `POST /projects/:id/unarchive` (arquivar/renomear Pessoal retorna 403).
- `POST /projects/:id/bots` (`{botId}`) e `DELETE /projects/:id/bots/:botId` gerenciam vínculo `bot_project`. O `DELETE` faz desvínculo lógico (`removed_at`), preservando o histórico (DMs, sessões, feedback e propostas), interrompe turnos ativos no projeto e revoga acesso (git, Vault, memória e novas sessões); revincular via `POST` limpa `removed_at` e restaura o histórico; um bot sem outro projeto permanece em Pessoal.
- `GET /projects/:id/memory`, `POST /projects/:id/memory` (`{content}`), `DELETE /projects/:id/memory/:memoryId` gerenciam a memória compartilhada do projeto (`project_memory`), combinada na busca híbrida RRF apenas quando o turno pertence ao mesmo `projectId`.

## Rotinas e webhooks · M3 (M3-05)

- `GET /routines?botId=&projectId=&state=&failedOnly=&after=&limit=50`, `GET /routines/:id`, `POST /routines`, `PATCH /routines/:id` (com `version`), `DELETE /routines/:id`, `POST /routines/:id/run` (202 `{routineRunId, runId}`), `GET /routines/:id/runs`, `POST /routines/:id/rotate-webhook-secret` (retorna `{secret}` uma única vez).
- `Routine = {id, botId, projectId, conversationId, name, prompt, triggerKind:"cron"|"github"|"webhook"|"email", triggerConfig, preapprovals:[{tool, targetPattern?}], state:"active"|"paused", nextRunAt?, lastRunAt?, lastRunStatus?, version, updatedAt}`. No M3, `triggerKind: "email"` é recusado para criação/ativação com `503 unavailable` até E4.2.
- `GET /routine-proposals?state=pending` e `POST /routine-proposals/:id/decision` (`{version, decision:"accept"|"reject", overrides?}`). Ferramenta `routine.propose` no gateway cria proposta pendente sem ativar nada automaticamente.
- **Ingresso público de webhooks (Tailscale Funnel, listener separado):** `POST /webhooks/github/:hookId` (valida `X-Hub-Signature-256` em tempo constante, deduplica `X-GitHub-Delivery` e confere `repo`) e `POST /webhooks/routines/:hookId` (valida Standard Webhooks `webhook-id`, `webhook-timestamp` ±5 min e `webhook-signature`). Todo payload entra marcado `untrusted: true` e nunca eleva permissão.

## Quadro de tarefas · M3 (M3-06)

- `GET /projects/:projectId/board?limit=&after=` retorna `{columns, tasks, nextCursor}` (cria as 4 colunas padrão `todo`, `in_progress`, `in_review`, `done` sob demanda). `columns` vem sempre completo; `tasks` é paginado em ordem estável `(columnId, position, id)`, com `limit` de 1 a 100 (padrão 50) e `after` igual ao `nextCursor` da página anterior (base64url opaco, válido só para o mesmo projeto; cursor inválido ou de outro projeto retorna 400). `nextCursor` é `null` na última página; a UI deve seguir o cursor até `null` para montar o quadro inteiro. `POST /projects/:projectId/board/columns`, `PATCH /projects/:projectId/board/columns/:columnId`, `DELETE /projects/:projectId/board/columns/:columnId` (409 se houver tarefas).
- `POST /projects/:projectId/tasks` (`{title?, description?, columnId?, assignedBotId?, githubIssue?:{repo, number}, startBot?}`), `PATCH /projects/:projectId/tasks/:taskId` (com `version`, 409 em conflito), `DELETE /projects/:projectId/tasks/:taskId`.
- `GET /projects/:projectId/github-issues?repo=&query=&page=` lista issues abertas de um repositório de `project_repo` via `resolveForProxy(..., "github_master")`.
- Ferramentas `issues.list` e `issues.update` no gateway operam estritamente dentro do `projectId` do turno ativo.

## Decisões e busca global · M3 (M3-07 e M3-08)

- `GET /decisions?state=pending|resolved&kind=&botId=&projectId=&after=&limit=50` retorna `{items, counts:{pending, byKind}, nextCursor}` agregando `approval`, `key_request`, `instruction_proposal`, `routine_proposal`, `memory_proposal` e `draft` em ordem estável (`createdAt DESC, id DESC`), sem segredos nem argumentos brutos.
- `POST /memory-proposals/:id/decision` (`{version, decision:"accept"|"reject", editedContent?}`) e `POST /drafts/:id/decision` (`{version, decision:"approve"|"discard", editedBody?}`), ambos idempotentes e com 409 em conflito de versão.
- `GET /search?q=<texto>&kinds=bots,projects,routines,tasks,messages&limit=20` retorna `{items:[{kind, id, title, subtitle?, snippet?, botId?, projectId?, conversationId?, updatedAt?}]}` autenticado no escopo do workspace, sem jamais incluir registros do Vault. `400 invalid_input` com `q` vazio ou acima de 120 caracteres após o `trim`, `kinds` fora da lista, `limit` fora de 1..50, parâmetro desconhecido ou repetido; `401` sem dispositivo válido. Até 10 itens por categoria, distribuídos por rodadas até o `limit`, e itens agrupados na ordem `bots, projects, routines, tasks, messages`. Mensagens só de vínculos ativos (`removed_at IS NULL`) em projetos não arquivados, sem mensagens de ferramenta.
- No desktop, `GET /search` passa pelo proxy estreito do Tauri (`apps/desktop/src-tauri/src/bots/rules.rs`), que recusa `%` e espaços no caminho. Por isso a web manda `q` num alfabeto seguro: letras e dígitos de qualquer idioma, `_`, `.`, `-`, `@`, `:` e `,`, com espaços como `+`, sem `..` e com até 120 caracteres; qualquer outro caractere vira espaço antes do envio (buscar `foo&bar` na VPS procura `foo bar`). O proxy valida o mesmo alfabeto, `kinds` da lista fechada sem repetição e `limit` de 1 a 50, e recodifica a URL final (`+` e `%XX`, que o servidor já lê). A busca local da ADE (`search.query`) recebe o texto como foi digitado.

## M4 · Convenções

- Tudo do M4 é aditivo: campos novos nos quadros do runner são opcionais, e clientes antigos continuam válidos.
- Toda mutação leva `Idempotency-Key` UUID, edição usa `version` (409 em divergência), lista usa cursor opaco base64url ligado aos filtros, e auditoria (`lockAuditChain` + `appendAudit`) vai na mesma transação da mudança.
- Recursos de bot conferem o vínculo `bot_project.removed_at IS NULL` a cada chamada.
- Resultado de ferramenta com conteúdo externo traz `untrusted: true` e `source` (`mcp:<slug>`, `email`, `whatsapp`, `web`). Nenhuma rota devolve valor de segredo, token, QR guardado ou texto do provedor.
- Chamadas do servidor a terceiros saem por `net/guarded-fetch.ts` e pelo proxy `egress-server` (portas 443, 993, 465 e 587).

## M4 · Base de ferramentas e conectores MCP (M4-01)

- `GET /bots/:id/projects/:projectId/grants` → `{rules: string[], version, updatedAt}`. `PUT /bots/:id/projects/:projectId/grants` recebe `{version, rules}` e substitui o conjunto (regras no formato de `scopes.ts`: `<escopo>`, `tool:<nome>`, `deny:<nome>`, `deny_scope:<escopo>`, `deny_class:<classe>`, `*`). Sem conjunto, nada é concedido além das permissões de git do vínculo (`gitRead` → `ade:suggest`; `gitWrite` com `gitRead` → `tool:git.open_pr`), que continuam valendo; negativas do conjunto vencem também essas. Sem conjunto, o GET devolve `{rules: [], version: 0, updatedAt: null}` e o primeiro PUT usa `version: 0`; cada PUT aceito soma 1. Versão divergente → 409. Exige `Idempotency-Key` (UUID); vínculo removido ou bot fora do projeto → 404. A auditoria (`bot.tool_grants.updated`) guarda só a quantidade de regras.
- `Connector = {id, projectId, name, slug, url, transport:"streamable_http"|"sse", authKind:"none"|"oauth"|"api_key", state:"pending_auth"|"ok"|"expired"|"error"|"disabled", toolCount, lastCheckedAt?, toolsSyncedAt?, errorCode?, version, updatedAt}`.
- `GET /projects/:projectId/connectors`, `POST /projects/:projectId/connectors` (`{name, url}` → 201 `{connector, next:"ready"|"authorize"|"api_key"}`; 409 com slug repetido), `GET /connectors/:id`, `PATCH /connectors/:id` (`{version, name?, enabled?}`), `DELETE /connectors/:id` (204; revoga tokens no Vault).
- `POST /connectors/:id/authorize` → `{authorizeUrl, expiresAt}` (10 min). `GET /api/v1/connectors/oauth/callback?code=&state=` (tailnet, navegador do dono) autentica pelo `state` de uso único e responde uma página curta sem dados. `POST /connectors/:id/api-key` recebe `{secretId, version}` (segredo de finalidade `connector`).
- `POST /connectors/:id/sync` (202), `GET /connectors/:id/tools` lista `{id, name, remoteName, description, inputSchema, hints, decision:"ask"|"allow"|"deny", changedSinceApproval, version}`. `PATCH /connectors/:id/tools/:toolId` recebe `{version, decision}`.
- **Público (Funnel):** `GET /webhooks/oauth/client-metadata.json` com o documento CIMD (`client_id` igual à própria URL, `redirect_uris` com o retorno na tailnet, `token_endpoint_auth_method: "none"`).
- **Detalhes da [4.1.2] (#283):** a criação sonda a URL (`https` público, porta 443; URL recusada pela saída protegida → 400, servidor fora → 503) e grava o conector já com `authKind`. `POST /connectors/:id/authorize` aceita corpo vazio ou `{}`; a URL com o `state` é credencial de uso único, então a mesma `Idempotency-Key` repetida dá 409 (nova chave recomeça e invalida a autorização anterior). Sem CIMD nem DCR, responde 409 e o conector fica com `errorCode: "manual_client_required"`. `POST /connectors/:id/api-key` (`version` é a do conector) liga uma chave de API em conector `api_key` ou, em conector `oauth`, o cliente informado pelo dono (valor `{"client_id", "client_secret"?, "token_endpoint_auth_method"?}`). O segredo é criado por `POST /secrets` com `purpose: "connector"` (opcional, só com concessão a projeto; nunca a bot, a todos os bots nem à ADE). `errorCode` do conector: `manual_client_required`, `oauth_discovery`, `oauth_issuer_mismatch`, `oauth_endpoint_blocked`, `pkce_unsupported`, `oauth_registration_failed`, `oauth_denied`, `oauth_exchange_failed`, `token_refresh_failed`, `unreachable`. A origem pública do CIMD vem de `BOTS_PUBLIC_ORIGIN` ou, sem ela, é o host de `BOTS_WEB_ORIGIN` na porta 8443 do Funnel.
- **Ferramentas:** `mcp.<slug>.<ferramenta>` no catálogo dinâmico do projeto, escopo `mcp:<slug>`. `ask` = classe `sensitive`, `allow` = `scoped_write`, `deny` = fora da lista.
- **Detalhes da [4.1.3] (#284):** `POST /connectors/:id/sync` aceita corpo vazio ou `{}`, exige `Idempotency-Key` e responde 202 com o `Connector` (409 fora de `ok`/`error`); a sincronização roda em segundo plano e termina com `connector-tools.changed` (e `connector.changed`, com `toolsSyncedAt` novo). Criar um conector aberto, concluir o OAuth ou ligar a chave de API já dispara a primeira. `GET /connectors/:id/tools?after=&limit=` pagina por `(name, id)` e devolve `{items, nextCursor}` com `ConnectorTool = {id, name, remoteName, description, inputSchema, hints, decision, changedSinceApproval, version, updatedAt}`; `description`, `inputSchema` e `hints` vêm do servidor MCP (só exibidos). `PATCH /connectors/:id/tools/:toolId` exige `Idempotency-Key`, devolve a `ConnectorTool` e emite `connector-tools.changed`; `allow` fixa o hash vigente. Hash novo depois de `allow` volta a `ask` com `changedSinceApproval: true`; `deny` continua `deny`; ferramenta que some do servidor sai da lista e, se voltar, volta em `ask`. Novos `errorCode`: `mcp_protocol` e `mcp_unauthorized`. A regra `mcp:<slug>` precisa estar explícita no conjunto do bot no projeto: `*` e `tool:` não a substituem. Resultado de `mcp.*` é `{content, isError, truncated?}` com `untrusted: true` e `source: "mcp:<slug>"`, cortado em 256 KB. `GET /connector-presets` devolve `{items: [{id, name, url, description, homepage}]}` (URLs sugeridas da folha "Adicionar"; hoje só o Executor.sh).
- **Eventos:** `connector.changed {connectorId, projectId, state}` e `connector-tools.changed {connectorId, projectId}`.
- **Runner:** `session.start` ganha `tools?: [{name, description, inputSchema}]` (até 128 ferramentas e 256 KB). O runner só oferece essas ferramentas ao cérebro: servidor MCP local `disruptive-tools` (stdio) para o Claude Code, definições nativas para a API e `mcpServers` para o ACP. `tool.result` ganha `untrusted?: true`, `source?: string` e `executeLocally?: true` (o runner executa a ferramenta já autorizada, como `browser.*`).

## M4 · E-mail (M4-02)

- `MailAccount = {id, projectId, label, address, imapHost, imapPort:993, smtpHost, smtpPort:465|587, username, state:"unchecked"|"ok"|"invalid"|"unavailable"|"disabled", lastCheckedAt?, version, updatedAt}`. A senha fica no Vault (`secretId`, finalidade `connector`) e nunca volta.
- `GET /projects/:projectId/mail-accounts`, `POST /projects/:projectId/mail-accounts` (`{label, address, imapHost, smtpHost, smtpPort, username, secretId}`), `GET /mail-accounts/:id`, `PATCH /mail-accounts/:id` (`version`), `DELETE /mail-accounts/:id`, `POST /mail-accounts/:id/check` → `{state, checkedAt}` com código curto em falha (`auth_failed`, `tls_failed`, `unreachable`, `timeout`).
- `GET /mail-accounts/:id/bots` e `PUT /mail-accounts/:id/bots/:botId` (`{version, canRead, canSend, recipients: string[]}`; cada destinatário é endereço exato ou `@dominio`).
- Rotinas: `triggerKind:"email"` aceito com `triggerConfig = {accountId, folder?, filter?:{from?:string[], subject?, text?}}`; 503 `unavailable` se a conta não estiver `ok` ou o bot não tiver `canRead`.
- Ferramentas: `email.search {accountId, query?, from?, since?, limit?:1..20}` e `email.read {accountId, messageId}` (classe `read`, escopo `email:read`); `email.send {accountId, to:string[1..10], subject, body, inReplyTo?}` (classe `external_send`, escopo `email:send`; todos os destinatários precisam estar no escopo); `draft.create` com `channelKind:"email"` grava `accountId`. Aprovar o rascunho envia uma única vez.
- Eventos: `mail-account.changed {accountId, projectId, state}`.

## M4 · WhatsApp (M4-03)

- `GET /whatsapp/account` → `{id, state:"pending_qr"|"connecting"|"connected"|"logged_out"|"error", ownerJid?, historyImportedAt?, version}`. `POST /whatsapp/account` (`{apiSecretId}`), `POST /whatsapp/account/pairing-code` (`{phone}`), `DELETE /whatsapp/account`, `POST /whatsapp/account/rotate-webhook` (204; o token novo vai direto ao gateway e ao Vault, nunca à UI).
- `GET /whatsapp/chats?query=&after=&limit=50` → `{id, kind:"self"|"direct"|"group", name, ownerOnly, lastMessageAt}`; `GET /whatsapp/chats/:id/messages?after=&limit=50` → `{id, fromMe, senderName?, kind, text, sentAt}` marcados `untrusted`.
- Níveis: `GET /whatsapp/chats/:id/scopes` → `[{botId, projectId, level:"blocked"|"draft"|"auto", version}]`; `PUT /whatsapp/chats/:id/scopes/:botId` (`{projectId, level, version}`; 409 se outro bot já é `auto` na conversa). `GET /bots/:id/whatsapp-defaults` e `PUT /bots/:id/whatsapp-defaults/:projectId` (`{level:"blocked"|"draft", version}`).
- Ligações do dono: `GET /whatsapp/links`, `PUT /whatsapp/links/:chatId/:botId` (`{projectId}`; só conversa `self` ou grupo `ownerOnly`), `DELETE /whatsapp/links/:chatId/:botId`.
- Detalhes dos níveis, padrões e ligações ([4.3.1]): sem linha gravada, o nível é `blocked` com `version: 0`, e o primeiro `PUT` usa `version: 0` (cada `PUT` aceito soma 1). O `GET` de níveis traz um item por vínculo ativo de bot e projeto (projetos não arquivados) e vem vazio numa conversa do dono; o de padrões traz `[{projectId, level, version}]`, um por projeto ativo do bot. `PUT` de nível em conversa do dono, ligação em conversa de terceiros e segundo bot ligado a um grupo respondem 409. Padrão sem conta ativa, conversa, bot ou vínculo de outro workspace, inexistente ou removido: 404. O `PUT` de ligação devolve `{chatId, botId, projectId, chatKind:"self"|"group", createdAt}` (o mesmo item do `GET`), e repeti-lo troca o projeto; o `DELETE` responde 204. A auditoria (`whatsapp.scope.updated`, `whatsapp.default.updated`, `whatsapp.link.updated`, `whatsapp.link.removed`) guarda só ids e o nível. `whatsapp.send` é decidido pelo nível efetivo na conversa de destino: `blocked` nega (`whatsapp_blocked`), `draft` pede decisão, `auto` envia a partir da DM do dono; `allowedExternalTargets` não vale para WhatsApp.
- **Público (Funnel):** `POST /webhooks/whatsapp/:token` (404 uniforme para token desconhecido, corpo até 256 KB, 120 req/min).
- Detalhes da conta e do webhook ([4.3.2], #290): `POST /whatsapp/account` responde 201 com a conta (`state: "pending_qr"`); 409 se já há conta ativa, 404 se `apiSecretId` não é segredo `connector` ativo do workspace, 503 sem `WHATSMIAU_URL` ou com o gateway fora (nada fica gravado). `POST /whatsapp/account/pairing-code` (`{phone}` só dígitos, 8 a 15) e `POST /whatsapp/account/rotate-webhook` (corpo vazio) respondem 204; `DELETE /whatsapp/account` responde 204 e revoga o token do webhook. Todas exigem `Idempotency-Key` UUID e gravam auditoria (`whatsapp.account.created`, `whatsapp.account.pairing_code`, `whatsapp.account.removed`, `whatsapp.webhook.rotated`, e `whatsapp.account.state` quando o gateway muda o estado). O evento guardado é `whatsapp.changed {state}`; `qr` e `pairingCode` entram só na entrega ao vivo pelo WebSocket, por até 60 s, e nunca no banco. Listas de conversas e mensagens: `limit` 1 a 50, `query` até 120 caracteres, cursor ligado à busca ou à conversa, `{items, nextCursor}`; cada mensagem traz `untrusted: true` e `source: "whatsapp"`. O webhook responde sem corpo: 202 (inclusive evento ignorado ou de outra instância), 400 JSON inválido, 404, 413, 429. Repetir um `remote_id` não grava nada. Formas em `packages/contracts/src/bots/whatsapp.ts`.
- Ferramentas: `whatsapp.list_chats {query?}` e `whatsapp.read {chatId, limit?:1..50}` (classe `read`, escopo `whatsapp:read`), `whatsapp.send {chatId, text}` (classe `external_send`, escopo `whatsapp:send`, decidido pelo nível) e `draft.create` com `channelKind:"whatsapp"`.
- Eventos: `whatsapp.changed {state, qr?, pairingCode?}` (o QR existe só no evento) e `whatsapp-chat.changed {chatId, lastMessageAt}`.

## M4 · Firecrawl (M4-04)

- `GET /integrations/firecrawl` → `{state:"ok"|"unavailable", checkedAt}`.
- Detalhes de [4.4.1] (#293): a rota exige dispositivo pareado (`Authorization: Bearer`; sem ele, 401; navegador de outra origem, 403) e não tem escrita. `checkedAt` é o momento da última checagem (`GET /` do Firecrawl com prazo de 2 s, guardada por 15 s). Sem `FIRECRAWL_URL`, `unavailable`. Formas e limites em `packages/contracts/src/bots/firecrawl.ts`.
- Ferramentas (classe `read`, escopo `web:read`): `web.read {url}` → `{url, title?, markdown, truncated}` e `web.crawl {url, limit?:1..20, includePaths?}` → `{pages:[{url, title?, markdown, truncated}], truncated}`. Resultado com `untrusted: true` e `source: "web"`. Falhas: `blocked_target`, `firecrawl_unavailable`, `timeout`, `rate_limited`.

## M4 · Browser do bot (M4-05)

- `BrowserSession = {id, botId, projectId, state:"queued"|"starting"|"active"|"idle"|"taken"|"closed"|"failed", holder:"bot"|"owner", currentHost?, queuePosition?, lastActivityAt?, version}`.
- `GET /bots/:id/browser` → `{session?}`. `POST /browser/:sessionId/take` (`{version}`), `POST /browser/:sessionId/return` (`{version, note?}`; a nota entra na DM como mensagem do dono), `POST /browser/:sessionId/close` (`{version}`), `DELETE /bots/:id/browser-profile` (204).
- `POST /browser/:sessionId/view-tickets` → `{ticket, expiresAt}` (uso único, 30 s). `WSS /api/v1/browser/:sessionId/view`: primeiro quadro `{type:"auth", ticket}` em até 5 s; servidor envia `{type:"frame", seq, mime:"image/jpeg", data, width, height}` (até 5 por segundo) e `{type:"state", state, holder, currentHost?}`; cliente envia `{type:"input", event}` só quando é o `holder`. Entrada do dono nunca é persistida nem registrada.
- Ferramentas (escopo `browser:use`, executadas no runner com `executeLocally`): `browser.open {url}`, `browser.read {}`, `browser.screenshot {}` (classe `read`); `browser.click {ref}`, `browser.type {ref, text}`, `browser.back {}` (classe `scoped_write`); `browser.submit {ref}` (classe `sensitive`); `browser.close {}`. Com o dono no controle, respondem `browser_taken`.
- **Quadros de controle do runner** (fora do envelope de sessão, com `{v:1, id}`): runner → servidor `browser.request {runId}`, `browser.state {sessionId, state, host?, title?}`, `browser.frame {sessionId, seq, data, width, height}`, `browser.closed {sessionId, reason}`; servidor → runner `browser.granted {sessionId}`, `browser.queued {position}`, `browser.watch {sessionId, watching}`, `browser.input {sessionId, event}`, `browser.control {sessionId, holder, note?}`, `browser.close {sessionId, reason}` e `browser.profile.clear {}`.
- Eventos: `browser.changed {botId, sessionId, state, holder, queuePosition?}`.

## M4 · Internet emprestada (M4-06)

- Ferramenta `internet.borrow {domain, reason}` (classe `internet`, escopo `internet:borrow`): sempre decisão; origem externa negada; sem emprestador conectado responde `pc_offline` e o cartão nasce `unavailable`. O cartão de `tool_approval` traz `loan:{id, domain, reason, maxMinutes:120}`.
- `GET /egress-loans?state=&after=&limit=50` → `{id, botId, projectId, runId, domain, reason, state:"pending"|"active"|"ended"|"denied"|"expired"|"unavailable", expiresAt?, endReason?, bytesUp, bytesDown, version}`. `POST /egress-loans/:id/end` (`{version}`).
- `POST /egress/lender-tickets` → `{ticket, expiresAt}` (só desktop pareado, pelo transporte nativo; uso único, 30 s). `WSS /api/v1/egress/lend`: primeiro quadro `{type:"auth", ticket, lending:"ask"}`. Servidor → PC: `{type:"loan.active", loanId, domain, expiresAt}`, `{type:"loan.ended", loanId}`, `{type:"open", streamId, loanId, host, port:443}`, `{type:"close", streamId}` e dados binários com o `streamId` no cabeçalho. PC → servidor: `{type:"opened", streamId}`, `{type:"refused", streamId, reason:"blocked"|"unreachable"|"not_loaned"|"timeout"}`, `close`, `pause`, `resume` e dados.
- **Relay interno** (rede isolada dos containers, fora de Serve e Funnel): proxy HTTP só `CONNECT <host>:443` com `Proxy-Authorization: Basic loan:<hmac>`; 403 para host fora do domínio do empréstimo, 503 sem emprestador.
- **Quadros de controle do runner:** servidor → runner `egress.loan {loanId, domain, relayUrl, credential, expiresAt}` e `egress.loan.end {loanId}`. O runner reinicia o Chromium com o mesmo perfil e um PAC que manda só o domínio do empréstimo (e subdomínios) para o relay.
- Eventos: `egress-loan.changed {loanId, botId, state, domain}`.

## M4 · Canais e roteador (M4-07)

- `Channel = {id, projectId, conversationId, name, topic, members:[{botId, readsAll}], pausedAt?, archivedAt?, version, updatedAt}`.
- `GET /projects/:projectId/channels`, `POST /projects/:projectId/channels` (`{name, topic?, members:[{botId, readsAll?}]}`; só bots ativos no projeto), `GET /channels/:id`, `PATCH /channels/:id` (`{version, name?, topic?}`), `POST /channels/:id/archive`, `PUT /channels/:id/members/:botId` (`{readsAll}`), `DELETE /channels/:id/members/:botId`, `POST /channels/:id/resume`.
- Mensagens pela rota de conversas. Num canal, `POST /conversations/:id/messages` retorna 202 `{messageId, runIds, routing:{strategy:"mention"|"jev"|"haiku"|"rules", botIds}}`; o item de mensagem ganha `authorBotId?`.
- `GET /channels/:id/routing/:messageId` → `{strategy, botIds, latencyMs?, errorCode?}`. `GET /router/status` → `{jev:"off"|"ok"|"invalid"|"no_credit", haiku:"off"|"ok"|"invalid"}`.
- Eventos: `channel.changed {channelId, projectId, pausedAt?, archived?}` e `router.decided {channelId, messageId, strategy, botIds}`.

## M4 · Skills (M4-08)

- `Skill = {id, name, description, sourceKind:"editor"|"zip"|"github", sourceRef?, currentVersion:{id, number}, archivedAt?, version, updatedAt}`. `SkillVersion = {id, skillId, number, state:"staged"|"published"|"discarded", files:[{path, mime, bytes}], note?, createdAt}`.
- `GET /skills?query=&after=&limit=50`, `GET /skills/:id`, `POST /skills` (`{content}` com o `SKILL.md`), `PATCH /skills/:id` (`{version, archived?}`), `GET /skills/:id/versions`, `GET /skill-versions/:id`, `POST /skills/:id/versions` (`{version, content, files?, note?}`), `POST /skills/:id/current` (`{version, versionId}`).
- `POST /skills/import/zip` (`application/zip`, até 10 MB) e `POST /skills/import/github` (`{url}`) → 201 com a prévia `{skillId?, versionId, name, description, files, diffFromCurrent?}`. `POST /skill-versions/:id/publish` (`{version}`) e `POST /skill-versions/:id/discard`.
- `GET /bots/:id/skills`, `PUT /bots/:id/skills/:skillId` (`{version, enabled, pinnedVersionId?}`), `DELETE /bots/:id/skills/:skillId`.
- Ferramenta `skill.read {name, path?}` (classe `read`, escopo `skills:read`, até 256 KB). O índice das skills ativas entra no prefixo de `session.start.instructions`.
- Eventos: `skill.changed {skillId, currentVersionId}`.
- Detalhes de [4.8.1] (#304): `GET /skills` aceita também `includeArchived=false|true` e ordena por `(name, id)`; `GET /skills/:id/versions` ordena por `number` decrescente; `GET /bots/:id/skills` pagina com `?after=&limit=` e devolve `BotSkill = {skillId, name, description, enabled, pinnedVersion?:{id, number}, currentVersion?:{id, number}, archivedAt?, version, addedAt}`. `GET /skill-versions/:id` devolve `SkillVersionDetail = {id, skillId, number, state, name, description, frontmatter, content, files:[{path, mime, bytes, text?}], note?, createdAt}` (`text` só em arquivos de texto; scripts sempre como texto). `POST /skills/:id/versions` aceita `files?: [{path, content}]` em texto UTF-8 e exige o mesmo `name` no frontmatter. `PUT /bots/:id/skills/:skillId` usa `version: 0` para criar a ligação; bot sem vínculo ativo (`bot_project.removed_at IS NULL`) ou de outro workspace → 404; skill arquivada → 409 ao ligar. Pacote recusado → 400 `{error:{code:"invalid_input", requestId, reason}}`, com `reason` na lista fechada `SkillRejectReason` de `packages/contracts/src/bots/skills.ts`, sem o valor recusado. Mudar o conjunto de skills de um bot emite `bot.changed`.
- Detalhes de [4.8.2] (#305): `POST /skills/import/zip` aceita `Content-Type` `application/zip` ou `application/x-zip-compressed`; `POST /skills/import/github` aceita `{url}` só na forma `https://github.com/<owner>/<repo>[/tree/<ref>[/<caminho>]]` (a `ref` é um segmento: branch, tag ou SHA). Ambas exigem `Idempotency-Key` UUID e devolvem 201 com `SkillImportPreview = {skillId, versionId, number, version, name, description, source:{kind:"zip"|"github", ref?}, files:[{path, mime, bytes}], diffFromCurrent?:{from:{id, number}, added, removed, changed, unchanged}}`; `version` é a da skill, a enviar em `POST /skill-versions/:id/publish` (`{version}`, 200 com a `Skill`, 409 fora de `staged` ou com `version` divergente). `POST /skill-versions/:id/discard` aceita corpo vazio ou `{}` e responde 204; descartar a única versão de uma skill nascida da importação apaga a skill. Com uma skill ativa do mesmo nome, a importação entra nela como nova versão `staged`; senão nasce uma skill sem `currentVersion`. No GitHub, `source.ref` é `owner/repo@<sha>` mais `:<caminho>` fora da raiz, e vira `sourceRef` da skill ao publicar. Novos `SkillRejectReason`: `skill.zip_too_large`, `skill.invalid_zip`, `skill.symlink`, `skill.compression_ratio`, `skill.no_skill_md`, `skill.github_invalid_url`, `skill.github_not_found`, `skill.github_too_large` (400) e `skill.github_unavailable` (503 `unavailable`, com `reason`). `skill.read` devolve texto (`skill`, versão, arquivo e a lista de arquivos de apoio, depois o conteúdo) com `untrusted: true` e `source: "skill:<nome>"`; binários e skills fora do bot do turno são recusados com `invalid_args`. O escopo `skills:read` entra nas regras efetivas do bot no projeto enquanto houver skill ativa (negativa explícita do dono continua vencendo). O índice no prefixo é o bloco `# Skills` com `- <nome>: <descrição em uma linha>`, em ordem por nome, montado ao iniciar o turno.

## M4 · Eventos novos

| Tipo | data |
|---|---|
| connector.changed | connectorId, projectId, state |
| connector-tools.changed | connectorId, projectId |
| mail-account.changed | accountId, projectId, state |
| whatsapp.changed | state, qr?, pairingCode? |
| whatsapp-chat.changed | chatId, lastMessageAt |
| browser.changed | botId, sessionId, state, holder, queuePosition? |
| egress-loan.changed | loanId, botId, state, domain |
| channel.changed | channelId, projectId, pausedAt?, archived? |
| router.decided | channelId, messageId, strategy, botIds |
| skill.changed | skillId, currentVersionId |
