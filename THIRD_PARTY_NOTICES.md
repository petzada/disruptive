# Avisos de terceiros

O disruptive é licenciado sob a AGPL-3.0-only. Partes dele vêm de outros projetos, listados abaixo com as suas licenças. Cada módulo portado ganha uma linha na tabela "Módulos portados", com a origem, a tag e o caminho.

## Atribuição exigida (AGPL-3.0, seção 7(b))

    Based on agentes.chat by AGENTESCHAT, LLC (https://agentes.chat)

Ela aparece em Ajustes › Sobre. "agentes", "agentes.chat" e os logos do agentes.chat são marcas da AGENTESCHAT, LLC. "DougBot" é marca dos seus donos. Nenhum desses nomes ou logos é usado como marca do disruptive.

## Projetos de origem

| Projeto | Origem | Licença | Aviso |
|---|---|---|---|
| T3 Code | github.com/pingdotgg/t3code (v0.1.15) | MIT | Copyright (c) 2026 T3 Tools Inc. "T3 Code" é marca da T3 Tools Inc. |
| agentes.chat | github.com/agentes-chat/agentes-chat (desktop-v0.9.12) | AGPL-3.0-only | Copyright (C) 2026 AGENTESCHAT, LLC and contributors |
| DougBot | github.com/DougBotAPP/DougBot (dougbot-desktop-v0.8.38) | AGPL-3.0-only | Baseado no agentes.chat; mesma atribuição acima |
| OpenBot | github.com/nightly-labs/openbot (v0.1.11) | Apache-2.0 | Copyright 2026 Norbert Bodziony (NOTICE: "This product includes software developed by Norbert Bodziony."). Arquivos modificados a partir dele estão listados abaixo |

## Fontes empacotadas

Empacotadas no app (ADR 0001), sem nenhuma chamada à rede. Entram como dependências de `@disruptive/tokens` e são importadas por `packages/tokens/fonts.css`.

| Fonte | Pacote | Licença | Aviso |
|---|---|---|---|
| Geist | `@fontsource-variable/geist` (5.3.1), de github.com/vercel/geist-font | SIL Open Font License 1.1 | Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font) |
| Geist Mono | `@fontsource-variable/geist-mono` (5.3.1), de github.com/vercel/geist-font | SIL Open Font License 1.1 | Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font) |

O texto da OFL 1.1 vai junto em cada pacote (`LICENSE`) e está em https://openfontlicense.org.

## Ícones empacotados

Os desenhos dos ícones vêm do Tabler Icons. `packages/ui/scripts/gen-icons.ts` lê `@tabler/icons` e grava só os ícones usados (outline) em `packages/ui/src/icon/icons.ts`; o componente `Icon` é nosso.

| Ícones | Pacote | Licença | Aviso |
|---|---|---|---|
| Tabler Icons (outline) | `@tabler/icons` (3.57.0), de github.com/tabler/tabler-icons | MIT | Copyright (c) 2020-2026 Paweł Kuna |

## Editor de código

A aba Arquivos usa o CodeMirror 6 como dependência (`@codemirror/*` e `@lezer/*`, de github.com/codemirror), sem código copiado: o tema e a ligação com o Solid são nossos.

| Projeto | Pacotes | Licença | Aviso |
|---|---|---|---|
| CodeMirror 6 | `@codemirror/state`, `view`, `commands`, `language`, `search` e `lang-*` (javascript, json, css, html, markdown, python, rust, yaml); `@lezer/highlight` | MIT | Copyright (C) 2018-2021 by Marijn Haverbeke <marijn@haverbeke.berlin> and others |

## Bibliotecas nativas empacotadas

Vão ao lado do sidecar do ade-server (`node_modules/`, por `bundle.resources` do Tauri), fora do executável. Busca de arquivos do `@` do composer (spike 0.5.2).

| Biblioteca | Pacote | Licença | Aviso |
|---|---|---|---|
| fff (Fast File Finder) | `@ff-labs/fff-node` (0.11.0) e `@ff-labs/fff-bin-<plataforma>` (0.11.0), de github.com/dmtrKovalenko/fff | MIT | Copyright (c) Dmitry Kovalenko |
| ffi-rs | `ffi-rs` (1.3.7) e `@yuuang/ffi-rs-<plataforma>` (1.3.7), de github.com/zhangyuang/node-ffi-rs | MIT | Copyright (c) 2019 zhangyuang |

## Ferramentas instaladas na imagem do runner

A imagem `disruptive-runner` (`apps/runner/Dockerfile`) instala, sem modificar, as ferramentas abaixo, em versões fixas. Nenhum código delas é copiado para o repositório.

| Ferramenta | Pacote e versão | Licença |
|---|---|---|
| Bun | `oven/bun:1.4.5` (binário) | MIT |
| Node.js | `node:24.24.0-bookworm-slim` (imagem base) | MIT |
| Git | pacote do Debian bookworm | GPL-2.0 |
| Claude Code CLI | `@anthropic-ai/claude-code` 2.1.346 | Proprietária (Anthropic PBC; uso sujeito aos termos da Anthropic) |
| Gemini CLI | `@google/gemini-cli` 0.73.0 | Apache-2.0 |
| agent-browser | `agent-browser` 0.45.0 | Apache-2.0 |
| Chromium | revisão fixada por `playwright-core` 1.66.0 (Apache-2.0), instalada pelo próprio `playwright-core` | BSD-3-Clause e licenças de terceiros do Chromium |

## Módulos portados

| Módulo no disruptive | Origem (projeto, tag, caminho) | Licença | Modificado |
|---|---|---|---|
| `apps/bots-server/src/board/{store,tools}.ts` | agentes.chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `packages/engine/src/{issues,issue-columns}.ts` | AGPL-3.0-only | Sim (inicialização sob demanda, ordenação, atribuição e movimentação adaptadas ao escopo do projeto, com auditoria, sem UI, marcas nem telemetria) |
| `apps/bots-server/src/vault/{client,store,resolve}.ts` | agentes.chat, desktop-v0.9.12, `packages/engine/src/{credentials,secrets}.ts` | AGPL-3.0-only | Sim (projeção de metadados, abertura por uso, revogação e rotação adaptadas às concessões e à auditoria transacional, sem cache ou telemetria) |
| `deploy/vault/host.ts`, `apps/bots-server/src/vault/client.ts` e `apps/bots-server/src/db/migrations/0008_vault.sql` | agentes.chat, desktop-v0.9.12, `packages/engine/src/{crypto,credentials,secrets}.ts`, `packages/engine/src/vault/seal.ts` e `packages/adapters/src/secret-box.ts` | AGPL-3.0-only | Sim (HKDF por propósito, AES-GCM com id autenticado, envelope versionado e projeção de metadados adaptados ao socket local, sem telemetria nem serviços externos) |
| `packages/contracts/src/machine/protocol.ts` (canal de máquina: `hello` com credencial, versão do protocolo, heartbeat, código de fechamento do runner, limite de tamanho do quadro, recusa de quadro desconhecido) | agentes.chat, desktop-v0.9.12, `packages/adapters/src/machine-protocol.ts` | AGPL-3.0-only | Sim (reescrito em Effect Schema e reduzido ao contrato do disruptive: só `session.start`, `message`, `interrupt`, `tool.result` e as respostas da sessão, com ack cumulativo e `seq`; sem `request` genérico, máquinas de desktop, VNC, MCP, tarefas, egress nem browser) |
| `apps/bots-server/src/bots/store.ts` (abertura idempotente de DM por par de escopo, limite de 100 mil caracteres por mensagem e threads de um nível vinculadas à mensagem raiz da conversa) | agentes.chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `packages/engine/src/{dms,messages,threads}.ts` | AGPL-3.0-only | Sim (reescrito para o schema multi-workspace do disruptive com Postgres e `conversation_dm_scope_key`, deduplicação por `client_message_id` e chaves de idempotência; sem canais públicos, audiências multi-tenant, reações, GIFs, figurinhas, missões, telemetria nem marcas) |
| `apps/bots-server/src/sessions/{queue,coordinator}.ts` (fila por conversa, direcionamento de respostas e sessões irmãs) | DougBot, dougbot-desktop-v0.8.38, `packages/engine/src/{parallel-work,steering,conversation-sessions}.ts` | AGPL-3.0-only | Sim (adaptado ao Postgres com trava por conversa, deduplicação por pedido, duas sessões por padrão e alvo explícito, sem classificação externa nem telemetria) |
| `apps/runner/src/connection.ts` (laço de sessão do socket com `hello` primeiro, vigia de dois heartbeats, reconexão com espera exponencial e variação, saída por recusa final) | agentes.chat, desktop-v0.9.12, `apps/server/runner/connection.ts` | AGPL-3.0-only | Sim (reescrito e podado: identidade conferida no `ready`, outbox com ack e reenvio, dedupe de quadros recebidos; sem welcome estendido, agentes, pins, MCP, tarefas, carga, tráfego de browser, egress nem standby) |
| `apps/runner/src/sessions.ts` (execução dos pedidos do servidor que sobrevive à queda do socket, um efeito por pedido) | agentes.chat, desktop-v0.9.12, `apps/server/runner/{handlers,daemon}.ts` (`RequestRunner`, `HeldTurns`, `RunnerDaemon`) | AGPL-3.0-only | Sim (reescrito: só sessões tipadas por `runId`, sem admissão por memória, celulares, desktop, instaladores, exec nem drivers de CLI, que chegam no M2-04) |
| `apps/runner/src/policy.ts` (política determinística, sem modelo, que nega primeiro e recusa o que não consegue ler com certeza) | agentes.chat, desktop-v0.9.12, `packages/adapters/src/command-policy.ts` | AGPL-3.0-only | Sim (reescrito: lista de ferramentas autorizadas, vazia por padrão, e bloqueio fixo de comandos de host; sem parser de shell, regras de push, merge, segredos nem perfis) |
| `apps/runner/src/claude/stream.ts` (leitura do stream-json do Claude Code: deltas da conversa principal, sessão, uso e classificação de falhas de login, limite do plano e modelo) | agentes.chat, desktop-v0.9.12, `apps/server/runner/brain.ts` (`ClaudeStreamParser`, `providerFailure`, `LIMIT_TEXT`, `userMessageLine`) | AGPL-3.0-only | Sim (reescrito e reduzido: sem steering, subagentes, compactação, relatórios de uso do plano nem ferramentas; falhas viram códigos curtos sem o texto do provedor) |
| `apps/runner/src/claude/launch.ts` e `apps/runner/src/claude/driver.ts` (argv do `claude -p` com stream-json, perfil sem ferramentas, um processo por sessão mantido entre turnos, `--resume` depois que o processo some) | agentes.chat, desktop-v0.9.12, `apps/server/runner/brain.ts` (`claudeBrainArgs`, `brainProfileLaunch` perfil `chat`, `ClaudeProcess`) e DougBot, dougbot-desktop-v0.8.38, `packages/engine/src/cli-session/*` (o bot como sessão de CLI) | AGPL-3.0-only | Sim (reescrito: uma conta só, a do container; ambiente por lista permitida, sem chave de API nem reserva paga; pasta e diário por projeto; sem MCP, prompt de permissão, contas múltiplas, steering nem tarefas em segundo plano) |
| `deploy/launcher/src/launcher.ts` e `apps/bots-server/src/machine/supervisor.ts` (servidor sobe o runner de cada inquilino com um segredo novo por subida, entregue em arquivo e nunca em argumento; identificador validado antes de qualquer efeito) | DougBot, dougbot-desktop-v0.8.38, `packages/adapters/src/sandbox-launcher.ts` | AGPL-3.0-only | Sim (reescrito para um container Docker por bot com launcher restrito no host, rede interna própria, limites fixos, volume próprio, trava por bot, credencial efêmera revogável e reconciliação; sem processos locais, pareamento por código nem pastas de workspace) |
| `apps/bots-server/src/sessions/judges/{evaluator,verdicts,decide,testing}.ts` (os três juízes de fim de turno, continuidade, pergunta e redação: perguntas de escolha tipadas, leitura das probabilidades com limiares, espera máxima do juiz, ordem das regras do fim de turno, "perguntar é aguardar" e o teto de duas continuações por pedido; avaliador simulado para testes) | agentes.chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `packages/engine/src/{judge,continuation,follow-through}.ts` (`Judge`, `withJudgeBudget`, `createFakeJudge`, `VERDICT_QUESTION`, `continuationVerdict`, `answerTurnEnd`, `CONTINUE`, `followThroughVerdict`, `FOLLOW_THROUGH_NUDGE`) | AGPL-3.0-only | Sim (reescrito e reduzido: avaliador injetado no lugar do Jev e do modelo pequeno pelo gateway, sem chamada de rede, cache, grupos, registro de uso nem custo; só perguntas de escolha com saída conferida; juiz que falha deixa o pedido aguardando o dono em vez de encerrar; sem ferramentas, cartões, missões, rotinas, aprendizado nem os vereditos `untried`, `unbacked` e `secret` como reescrita; a redação só marca) |
| `apps/bots-server/src/memory/{store,embeddings}.ts` (busca híbrida, embeddings e origem das lembranças) | agentes.chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `packages/adapters/src/search.ts`, `packages/providers/src/embeddings.ts` e `packages/engine/src/context/items.ts` | AGPL-3.0-only | Sim (RRF com k=60 após limitar o escopo, bge-m3 por API autorizada, pendências para reindexação e fonte externa marcada como dado não confiável, sem telemetria nem serviços do original) |
| `apps/bots-server/src/audit/chain.ts` (cadeia de auditoria por workspace: serialização JSON canônica, SHA-256 com `GENESIS_HASH`, trava transacional via `pg_advisory_xact_lock`, normalização de UUID e verificação em lotes) | DougBot, dougbot-desktop-v0.8.38 (commit 18b31a7ef53cb29ef54abb3781fda3fbc341849d), `packages/engine/src/audit-chain.ts` | AGPL-3.0-only | Sim (reescrito para o schema `audit_log` do disruptive sem colunas de argumentos/detalhes/conteúdo, com validação estrita de campos estruturados, sem backfill, checkpoints Ed25519, anotações, `AsyncLocalStorage`, bypass de purga nem marcas) |
| `apps/runner/src/git/{client,guard}.ts` | agentes.chat (github.com/agentes-chat/agentes-chat), desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `apps/server/runner/{git,git-guard}.ts` | AGPL-3.0-only | Sim (helper efêmero por comando, sem arquivo de credencial, somente o proxy da instância e configuração local restrita) |
| `apps/bots-server/src/git/{proxy,credential,signature,pack,inflate}.ts` | agentes.chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `packages/engine/src/git/{proxy,credential,signature,pack,inflate}.ts` | AGPL-3.0-only | Sim (HMAC por projeto e instância, Vault, auditoria e rede privada, assinatura de PR sem marca, comandos e limites de pack mais restritos) |
| `apps/bots-server/src/routines/{cron,rrule,webhooks,github-events}.ts` | github.com/agentes-chat/agentes-chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `packages/engine/src/{cron,rrule,git/github-events}.ts` e `packages/adapters/src/standard-webhooks.ts` | AGPL-3.0-only | Sim (cron de cinco campos, recorrência reduzida ao calendário local, extração de repositório e branch, assinatura sobre os bytes recebidos e segredo do Vault) |
| `apps/bots-server/src/routines/preapprovals.ts` e `tools/{gateway,policy}.ts` | github.com/agentes-chat/agentes-chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `packages/engine/src/approval-rules.ts` | AGPL-3.0-only | Sim (limite de 20 regras, releitura e cobertura por ação, restritas ao turno, projeto, bot e alvo da rotina ativa) |
| `apps/bots-server/src/tools/{catalog,scopes,policy,gateway}.ts` (gateway central de autorização de ferramentas, precedência de negativa explícita, avaliação de escopos e dependências `needs`, política por classe e origem externa não confiável, resumo criptográfico de parâmetros para aprovações) | agentes.chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `packages/engine/src/tools/{gateway,run-policy,scopes,permission}.ts` | AGPL-3.0-only | Sim (reescrito e podado para o schema do disruptive com conferência de `bot_turn`/`bot_session`/`bot_project` no servidor, bloqueio fixo de comandos de host, merge, deploy e internet, retenção sem execução até #175 e auditoria encadeada sem argumentos; sem Composio, multi-tenant, conectores, telemetria nem marcas) |
| `apps/bots-server/src/approvals/{store,service}.ts` (persistência de pedidos de aprovação, decisão única transacional com `FOR UPDATE`, expiração no relógio do servidor, limite de tamanho do motivo, recusa alimentando aprendizado e auditoria encadeada) | agentes.chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `packages/engine/src/approvals.ts` (referência também a `approval-{rules,covers,requests,order}.ts`) | AGPL-3.0-only | Sim (reescrito e reduzido para o modelo de dono único do disruptive em `tool_approval` sem persistir argumentos em claro — apenas `args_hash` SHA-256 — com controle de versão otimista, consumo único durável, revalidação pelo gateway antes do efeito e reconciliação de efeito externo incerto; sem multi-tenant, coberturas, aprovação em lote, Composio, telemetria nem marcas) |
| `apps/ade-server/src/socketHeartbeat.ts` | T3 Code, v0.1.15, `apps/server/src/socketHeartbeat.ts` | MIT | Não (cópia; só formatação) |
| `apps/ade-server/src/http.ts` (rota `/ws`: checagem antes do upgrade e heartbeat no socket) | T3 Code, v0.1.15, `apps/server/src/ws.ts` | MIT | Sim (reescrito e podado: token local em vez de sessões) |
| `apps/ade-server/src/rpc.ts` (um `RpcServer` por WebSocket com `makeProtocolWithHttpEffectWebsocket`, heartbeat embrulhando o upgrade) | T3 Code, v0.1.15, `apps/server/src/ws.ts` | MIT | Sim (podado: sem sessões, escopos, analytics, janela de ack nem divisão de frames) |
| `packages/contracts/src/{rpc.ts,groups/server.ts,errors.ts}` (`RpcGroup` com `Rpc.make` e erros tipados por `_tag`) | T3 Code, v0.1.15, `packages/contracts/src/rpc.ts` | MIT | Sim (reescrito: só `server.info` e os erros do contrato do disruptive) |
| `packages/contracts/src/client/AdeClient.ts` (uma sessão por socket: `makeProtocolSocket` sem retentativa, `ConnectionHooks` e redial pelo laço da sessão) | T3 Code, v0.1.15, `packages/client-runtime/src/rpc/{session,protocol}.ts` | MIT | Sim (reescrito e podado: sem relay, peer, device, cloud, mcpApps, config em stream nem janela de ack; backoff próprio com teto de 5 s) |
| `apps/ade-server/src/logging.ts` (`Logger.layer` que substitui os loggers padrão) | T3 Code, v0.1.15, `apps/server/src/serverLogger.ts` | MIT | Sim (sem OTLP; arquivo JSON diário com rotação) |
| `apps/ade-server/src/persistence/Sqlite.ts` (pragmas na abertura e migração na subida) | T3 Code, v0.1.15, `apps/server/src/persistence/Sqlite.ts` | MIT | Sim (sobre `@effect/sql-sqlite-bun` em vez do `nodeSqliteClient`; sem workers, dono do banco, auto_vacuum e reparo de banco danificado) |
| `apps/ade-server/src/persistence/Migrations.ts` (migrações importadas estaticamente no `Migrator` do Effect) | T3 Code, v0.1.15, `apps/server/src/persistence/Migrations.ts` | MIT | Sim (migrações novas, a partir da 0001; sem progresso nem reconciliação do v2) |
| `apps/ade-server/src/persistence/Outbox.ts` (claim com `UPDATE … RETURNING`, nova tentativa com atraso) | T3 Code, v0.1.15, `apps/server/src/orchestration-v2/EffectOutbox.ts` | MIT | Sim (reescrito e podado: lease por `next_at` em vez de dono, sem tipos de efeito do T3, sem cancelamento nem limpeza) |
| `apps/ade-server/src/persistence/EventStore.ts` (forma do serviço `append`/leitura por `seq`) | T3 Code, v0.1.15, `apps/server/src/orchestration-v2/EventStore.ts` | MIT | Sim (reescrito: tabela única `events`, payload JSON livre, sem comandos nem streams) |
| `apps/ade-server/src/project/gitCloneProgress.ts` (parse das linhas de progresso do `git clone --progress`) | T3 Code, v0.1.15, `apps/server/src/project/gitCloneProgress.ts` | MIT | Sim (sem os auxiliares de Git LFS e sem `detail`; acrescenta a porcentagem do clone inteiro e a divisão das linhas por `\r`) |
| `apps/ade-server/src/project/paths.ts` (`pathKey` e `withoutRemoteUrlCredentials`) | T3 Code, v0.1.15, `packages/shared/src/{path,cloneUrl}.ts` | MIT | Sim (só a normalização para comparação e a remoção de credenciais) |
| `apps/ade-server/src/project/ProjectService.ts` (adição idempotente por caminho normalizado; clone com progresso) | T3 Code, v0.1.15, `apps/server/src/project/{ProjectService,ProjectCloneTracker,RepositoryIdentityResolver}.ts` | MIT | Sim (reescrito e podado: sem orquestração, cloud, favicons, sessões importadas, scripts de setup, pastas rastreadas nem provedores além do GitHub) |
| `apps/ade-server/src/github/client.ts` (detecção de rate limit, horário de liberação por `Retry-After`/`x-ratelimit-reset`, mensagens de erro do corpo, cabeçalhos da API) | T3 Code, v0.1.15, `packages/source-control-github/src/server/{GitHubRequestPolicy,GitHubRest}.ts` | MIT | Sim (reescrito sobre `fetch`: sem GitHub App, reserva de cota, credencial fixada, outras forges nem telemetria; `User-Agent` genérico) |
| `apps/ade-server/src/github/auth.ts` (ordem env > gh; `gh auth token` sem prompt, sem debug e sem token enterprise) | T3 Code, v0.1.15, `packages/source-control-github/src/server/GitHubCredentials.ts` | MIT | Sim (reescrito: só github.com, sem cache por host nem conta; acrescenta o keyring) |
| `apps/ade-server/src/thread/slug.ts` (`foldLatinDiacritics`, nomes reservados do Windows, sufixo `-2`, `-3` em colisão) | T3 Code, v0.1.15, `packages/shared/src/{path,git}.ts` (`foldLatinDiacritics`, `newProjectFolderName`, `sanitizeBranchFragment`, `resolveAutoFeatureBranchName`) | MIT | Sim (reescrito: slug ASCII de até 40 caracteres, sem prefixos de branch nem `/`) |
| `apps/ade-server/src/git/worktree.ts` (ordem da branch padrão e da base local da worktree) | T3 Code, v0.1.15, `apps/server/src/orchestration-v2/ThreadLaunchService.ts` (`resolveBaseRef`) e `apps/server/src/vcs/GitVcsDriverCore.ts` (`resolveDefaultBranchName`) | MIT | Sim (reescrito sobre chamadas simples ao `git` do sistema, com limite de tempo; sem submódulos, sparse checkout, locks nem worktrees compartilhadas) |
| `apps/ade-server/src/git/worktreeRemoval.ts` (remoção segura da worktree: checagens que o Git faria, apagar sem seguir junções com o `.git` por último, e só depois `git worktree remove` para os metadados) | T3 Code, v0.1.15, `apps/server/src/vcs/worktreeRemoval.ts` (`removeLinkedWorktree`) | MIT | Sim (reescrito sobre `node:fs` e o `git` do sistema; sem git-annex; acrescenta a recusa fora da pasta de worktrees) |
| `apps/ade-server/src/textGeneration/claudeExecutable.ts` (o `.exe` real por trás dos shims `.cmd` do npm, WinGet e pnpm) | T3 Code, v0.1.15, `apps/server/src/provider/Drivers/ClaudeExecutable.ts` | MIT | Sim (funções simples em vez de serviços Effect; sem a entrada `cli.js`; acrescenta `~/.local/bin` e o ambiente do filho do spike 0.5.3) |
| `apps/ade-server/src/textGeneration/{TitleGenerator,ClaudeTitleGenerator}.ts` (prompt do título: assunto e resultado, sem instruções incidentais) | T3 Code, v0.1.15, `packages/provider-core/src/server/textGenerationPrompts.ts` (`initialThreadTitlePrompt`) e `apps/server/src/textGeneration/ClaudeTextGeneration.ts` | MIT | Sim (prompt reduzido, até 6 palavras no idioma da mensagem, saída em texto; roda pelo Claude Agent SDK em vez do CLI à mão) |
| `apps/ade-server/src/provider/claude/{ClaudeAdapter,permissions,translate}.ts` (opções da `query()` em streaming de entrada, política de permissão `auto`/`bypassPermissions` com `canUseTool` em todos os modos, ponte `canUseTool` → aprovação e `AskUserQuestion`, interrupt, steer ativo com `priority: "next"`, uuids de prompt e segmentos do turno, projeção do stream do SDK, limite de uso com horário de liberação, supressão do aviso `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`) | T3 Code, v0.1.15, `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` e `packages/contracts/src/providerPolicy.ts` | MIT | Sim (fatias reescritas: sem cloud, relay, telemetria, plan mode, árvore de subagentes, hooks nem rewind; eventos normalizados próprios) |
| `apps/ade-server/src/provider/claude/claudeStatus.ts` (`claude auth status --json` → `loggedIn`) | T3 Code, v0.1.15, `apps/server/src/provider/ClaudeAuth.ts` | MIT | Sim (só a checagem; sem login nem logout pelo servidor; acrescenta a versão mínima do spike 0.5.3) |
| `apps/ade-server/src/provider/ProviderAdapter.ts` (sessão de provedor com eventos normalizados) | T3 Code, v0.1.15, `packages/provider-core` e `apps/server/src/orchestration-v2/Adapters/ProviderAdapterV2` | MIT | Sim (interface própria, bem menor, sobre promessas e iteráveis assíncronos) |
| `apps/ade-server/src/orchestration/Orchestrator.ts` (entrada de mensagens: inicia, enfileira ou faz steer; fila da thread com ordem, pausa e despacho; controle do turno com interrupt e parada forçada; recuperação de turnos cortados por um reinício) | T3 Code, v0.1.15, `apps/server/src/orchestration-v2/{Orchestrator,ThreadMessageIntake,ProviderTurnControlService,ProviderRuntimeRecoveryService,QueuedRunOrder}.ts` | MIT | Sim (fatias reescritas sobre SQLite e `EventStore` próprios; sem o importador v1, projeções nem relay) |
| `apps/ade-server/src/textGeneration/{ShipTextGenerator,ClaudeShipTextGenerator}.ts` (prompts de mensagem de commit e de título/corpo de PR, `limitSection`, limpeza do assunto) | T3 Code, v0.1.15, `packages/provider-core/src/server/textGenerationPrompts.ts` (`buildCommitMessagePrompt`, `buildPrContentPrompt`) e `textGenerationUtils.ts` (`limitSection`, `sanitizeCommitSubject`) | MIT | Sim (Conventional Commits e corpo da PR em pt-BR com `Closes #N`; sem templates, políticas, branch nem atribuição; roda pelo Claude Agent SDK) |
| `apps/ade-server/src/git/{GitService,shipGit,pullRequests}.ts` (sequência commit → push → PR, e criar ou atualizar a PR aberta da branch) | T3 Code, v0.1.15, `apps/server/src/git/{GitManager,GitWorkflowService}.ts` | MIT | Sim (reescrito sobre chamadas simples ao `git` e ao `fetch`: sem stacked actions, aprovação de hooks, outras forges nem telemetria; erros viram cartões tipados) |
| `apps/web/src/terminal/ghostty/{core,renderer,runtime,keyCodes,surface}.ts` (terminal ghostty-web: núcleo WASM, renderer em canvas, entrada, IME, seleção, links e rolagem) | T3 Code, v0.1.15, `apps/web/src/terminal/ghostty/` | MIT | Sim: scrollback fixo em 64 MB; helpers de `@t3tools/shared` trocados por `platform.ts` local; `surface.ts` sem i18n do T3 (rótulos vêm do app), sem a fonte Nerd Font e com classes CSS próprias. O spike `spikes/0.5.5-ghostty/` guarda a cópia medida |
| `apps/web/src/lib/terminal/links.ts` (`collectWrappedTerminalLinkLine`) | T3 Code, v0.1.15, `apps/web/src/terminal-links.ts` | MIT | Sim (a detecção de links foi reescrita, menor) |
| `apps/web/src/terminal/ghostty/vendor/ghostty-vt.wasm` e `ghostty-write-pty.wasm` (também no spike 0.5.5) | T3 Code, v0.1.15, `apps/web/src/terminal/ghostty/vendor/` (build de `libghostty-vt` do Ghostty, revisão `573c4a21e02311ae87844af26b6a7a179f82858e`) | MIT (T3 Code e Ghostty) | Não |
| `apps/ade-server/src/terminal/PtyAdapter.ts` (interface do PTY como serviço do Effect) | T3 Code, v0.1.15, `packages/shared/src/PtyAdapter.ts` | MIT | Sim (`kill()` assíncrono que encerra a árvore, erro com `Data.TaggedError`; o `NodePtyAdapter` não foi portado: o adaptador é o `BunPtyAdapter`, novo, sobre `Bun.Terminal`) |
| `apps/ade-server/src/terminal/TerminalManager.ts` e `shell.ts` (gerência dos terminais, busca do shell, setup UTF-8 do PowerShell e filtro do ambiente) | T3 Code, v0.1.15, `apps/server/src/terminal/Manager.ts` | MIT | Sim (reescrito e muito podado: terminais globais só em memória, sem histórico em disco, sem sessões por thread, sem polling de subprocessos nem snapshots; saída agrupada em janelas de ~12 ms) |
| `apps/ade-server/src/prWatch/{PrWatcher,prGitHub}.ts` (acompanhar a PR: checks do head com falha/pendente/ok, reviews e comentários novos desde a última leitura, aviso ao agente) | T3 Code, v0.1.15, `apps/server/src/orchestration-v2/{pullRequestWatch,PullRequestWatchReactor}.ts` | MIT | Sim (reescrito: REST com ETag em vez de GraphQL, sem limite de despertares, heurísticas de bots, fila de merge nem aprovação de workflows; "Corrigir" manual com logs do Actions) |
| `apps/egress-proxy/src/proxy.ts` (proxy HTTP e CONNECT que confere o destino e conecta no endereço conferido; leitura do cabeçalho, `targetOf`, `forwardedHead`, respostas de recusa) | DougBot, dougbot-desktop-v0.8.38, `apps/server/src/server-browser/proxy.ts` | AGPL-3.0-only | Sim (sem senha por processo, IP fixo por workspace nem upstream encadeado; escuta nas redes internas dos bots; acrescenta limite de conexões, prazo de conexão, portas configuráveis e eventos sem host) |
| `apps/egress-proxy/src/{address,target}.ts` (`isBlockedAddress`, leitura dos grupos IPv6, `publicHostAddress` com todos os endereços conferidos) | DougBot, dougbot-desktop-v0.8.38, `packages/engine/src/net-guard.ts` | AGPL-3.0-only | Sim (IPv4 por tabela de faixas, com documentação, benchmark e relay 6to4; IPv6 só unicast global, fora NAT64, 6to4, Teredo e documentação; resolução com prazo e preferência por IPv4; sem os `fetch` protegidos nem a lista de servidores MCP privados) |
| `apps/bots-server/src/net/guarded-fetch.ts` (saída protegida do servidor: checagem de destino depois de resolver, recusa de rede privada, tailnet, metadata e IPv6 fora do unicast global, redirecionamento nunca seguido sem nova checagem) | DougBot, dougbot-desktop-v0.8.38, `packages/engine/src/net-guard.ts` (via `apps/egress-proxy/src/{address,target}.ts`) | AGPL-3.0-only | Sim (redirecionamentos seguidos um a um com nova checagem e limite, credenciais removidas ao trocar de origem, portas permitidas por chamador e saída opcional pelo `egress-server`; sem IP fixado por conexão, lista de servidores MCP privados nem telemetria) |
| `apps/runner/src/tools/{bridge,mcp-server}.ts` (servidor MCP stdio dentro do container que repassa `tools/list` e `tools/call` ao runner) | agentes.chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `apps/server/runner/mcp.ts` | AGPL-3.0-only | Sim (reescrito e reduzido: só as ferramentas de `session.start.tools`, ponte HTTP em 127.0.0.1 com token por sessão, toda chamada vira `tool.request` decidida pelo gateway do servidor; sem servidores remotos, recursos, prompts, argumentos ou resultados em log, telemetria nem marcas) |
| `apps/bots-server/src/firecrawl/{client,health}.ts` (Firecrawl self-host: checagem de saúde curta com prazo, servidor segue sem ele; URL alvo conferida pelo guard de destino público antes de chegar ao Firecrawl, recusa nunca entregue a ele) | DougBot, dougbot-desktop-v0.8.38, `apps/server/src/firecrawl-local/{driver,index}.ts` e o comportamento do ADR doug-0068 | AGPL-3.0-only | Sim (só a checagem de saúde, com resultado guardado e checagens juntadas; o Firecrawl roda como serviços oficiais do compose, sem processo filho, porta livre nem reinício próprio; cliente reescrito para `/v2/scrape` e `/v2/crawl` com prazos, limites de tamanho, mesmo host e códigos curtos) |
| `deploy/compose.yaml` (padrões do compose da VPS: porta só em loopback, healthcheck do Postgres por TCP, `shm_size`, `init`, `no-new-privileges`, `cap_drop` e raiz somente leitura no servidor) | DougBot, dougbot-desktop-v0.8.38, `docker-compose.yml` | AGPL-3.0-only | Sim (reescrito para o disruptive: Postgres 17, Firecrawl como serviços próprios em redes internas, segredos por arquivo, runner só preparado; sem updater com socket do Docker, Tailscale, Caddy, WhatsApp, fala, embeddings nem reunião) |
| `deploy/backup/backup.sh` (pg_dump, cifra age e envio ao R2 por rclone) | DougBot, dougbot-desktop-v0.8.38, `deploy/backup/backup.sh` | AGPL-3.0-only | Sim (timer no host, publicação atômica, sete cópias locais verificadas, credenciais por arquivo e cifra obrigatória no envio) |
| `deploy/update/update.sh` (trava exclusiva, inspeção da imagem ativa, troca pelo Compose, saúde e reversão) | DougBot, dougbot-desktop-v0.8.38, `deploy/update/doug-update.sh` e `packages/engine/src/server-update.ts` | AGPL-3.0-only | Sim (serviço no host, estado atômico, aprovação por digest e hash de migração, pausa pelo socket interno e backup validado, sem consulta externa de versões) |
| `apps/bots-server/src/skills/parse.ts` (leitura do `SKILL.md`: frontmatter YAML com orçamento de nós e leitura por linhas de reserva, `name` e `description` obrigatórios, limites do corpo, classificação de arquivos por extensão e caminhos seguros) | agentes.chat, desktop-v0.9.12 (commit 50ddf19da36d276e75f4799e6bcff0a0433e8a7e), `packages/engine/src/skills.ts` (`parseSkillMarkdown`, `validateSkill`, `classifyFile`, `skillSourceHash`) | AGPL-3.0-only | Sim (limites reduzidos a 200 arquivos, 5 MB por versão e 1 MB por arquivo; motivos de recusa em lista fechada; scripts guardados só como texto, sem `run_skill_script`; binários só imagem e PDF com assinatura conferida; sem biblioteca pública, atualização automática, organizações nem telemetria) |

## Ghostty (`libghostty-vt`)

O `ghostty-vt.wasm` é um build do `libghostty-vt`, do Ghostty (github.com/ghostty-org/ghostty), sob a licença MIT: "Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors". O texto completo vai junto do WASM, em `apps/web/src/terminal/ghostty/vendor/LICENSE-ghostty`.

## Texto da licença MIT (T3 Code)

    MIT License

    Copyright (c) 2026 T3 Tools Inc.

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

## Apache-2.0 (OpenBot v0.1.11)

O texto completo da Apache License 2.0 está em https://www.apache.org/licenses/LICENSE-2.0. O arquivo NOTICE do OpenBot v0.1.11 é reproduzido aqui quando o primeiro módulo dele for portado.
