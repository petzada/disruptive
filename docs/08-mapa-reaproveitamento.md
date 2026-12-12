# Mapa de reaproveitamento (2026-12-11)

O que copiar de cada referência para cumprir `07-decisoes-rodada-2.md`.

Raízes:
- `T3` = `reference/t3code-v0.1.15` (MIT)
- `A` = `reference/agentes-chat` (AGPL, mais novo)
- `D` = `reference/dougbot-desktop-v0.8.38` (AGPL)

Classes:
- **a**: entra quase igual;
- **b**: entra com adaptação;
- **c**: só serve de referência de comportamento.

Regra geral: componentes React nunca são copiados (a UI é Solid). Só entra lógica TypeScript sem UI.

## ADE (PC): portar do T3 para Bun + Effect

| Feature | Onde | Classe e o que adaptar |
|---|---|---|
| Contrato RPC | `T3/packages/contracts` (`rpc.ts`, `orchestrationV2.ts`) e `T3/packages/client-runtime/src/{rpc,connection}` (sem React) | **a.** Podar relay, peer, device, cloud e mcpApps. Vira `packages/contracts` e a camada de dados da UI Solid. |
| Persistência (eventos, projeções, outbox) | `T3/apps/server/src/orchestration-v2/{EventStore,EventSink,ProjectionStore,EffectOutbox,EffectWorker}.ts` e `persistence/` | **b.** Trocar o `node:sqlite` (`packages/shared/src/nodeSqliteClient.ts`) por um SqlClient em `bun:sqlite`. Começar com migrações novas e curtas, e não com as 150 do T3. |
| Orquestrador | `orchestration-v2/{Orchestrator,ThreadMessageIntake,ProviderTurnControlService,QueuedRunOrder,ProviderRuntimeRecoveryService,RestartContinuation,ThreadLaunchService}.ts` | **b.** É grande (cerca de 78 mil linhas no total). Portar em fatias e largar o importador v1. |
| Claude Code | `orchestration-v2/Adapters/ClaudeAdapterV2.ts`, `provider/Drivers/Claude*` e `packages/provider-core` | **b.** Trocar o spawn do Node. Os modos `auto` e `full-access`/bypass já existem (`contracts/src/providerPolicy.ts`). Fila e steer: `deliveryIntent` com `auto`, `steer` e `restart`. |
| Codex | `packages/effect-codex-app-server` e `CodexAdapterV2.ts` | **a/b** (M5). |
| Gemini e Grok (ACP) | `packages/effect-acp`, `provider-acp` e `provider-acp-registry` | **a/b** (M5). Os dois entram pelo registro ACP. |
| "API direta" como agente | Não existe no T3. Só há geração de texto: `textGeneration/textGeneratorDrivers.ts` | **Construir** (M5): um adaptador de agente sobre API (Anthropic ou OpenAI-compatível), com as ferramentas do servidor local. |
| Worktrees | `ThreadLaunchService.ts` (`resolveDefaultBranchName`), `packages/shared/src/git.ts`, `vcs/{GitVcsDriverCore,worktreeRemoval}.ts`, `ThreadSettlementService.ts` (limpeza após o merge) | **a.** Ajustar o nome da branch para `dsr/<slug>`. |
| Git e PR | `git/{GitManager,GitWorkflowService}.ts`, `pullRequest/` e `packages/source-control-github` | **b.** Ordem de autenticação: token do Vault, depois `GH_TOKEN`, depois `gh auth token`. Remover o GitHub App do T3 e as outras forges. HTTP por `fetch`. |
| CI e reviews de volta ao agente | `orchestration-v2/{pullRequestWatch,PullRequestWatchReactor}.ts` | **a.** |
| Issue vira thread | `issue/IssueService.ts`, `ThreadIssueService.ts` e `GitHubIssueTracker.ts` | **a.** |
| Diff | `checkpointing/` e `@pierre/diffs` (núcleo sem framework, com o patch em `T3/patches/`) | **a.** O wrapper React vira Solid. |
| Terminal | `terminal/{Manager,OutputProtocol}.ts`, `shared/PtyAdapter.ts`; web: `apps/web/src/terminal/ghostty/*` com o WASM | Servidor **b**: um `PtyAdapter` novo em Bun. Web **a**: só o `surface.ts` usa `gt-react`. |
| Composer | `workspace/{WorkspaceSearchIndex,WorkspaceEntries}.ts`, `attachmentStore.ts`, `provider/Drivers/{ClaudeSkills,ClaudeSkillDispatch}.ts` e `shared/composer*` | **a/b.** O `@ff-labs/fff-node` é nativo: testar no Bun ou trocar por ripgrep. |
| Títulos, commit e PR (texto) | `textGeneration/` e `provider-core/server/textGenerationPrompts.ts` (padrão: Claude `claude-haiku-5-5`) | **a.** |
| Compactação | `IdleCompaction.ts`, `ContextHandoffService.ts` e `shared/claudeCompaction.ts` | **b.** Base da nossa compactação comum a 85%. |
| Projetos e arquivos | `project/{ProjectService,ManagedProjectFolders}.ts`, `workspace/{WorkspaceFileSystem,WorkspaceFolders}.ts` e `@pierre/trees` | **a.** |
| Preview | `preview/ServerBrowser*.ts` (playwright-core) e `apps/desktop/src/preview/{PickPreload,PickedElementPayload,Recording*}.ts` | **b** (M5). O seletor de elemento vira script injetado sem IPC do Electron. |
| Uso e avisos | `usage/UsageService.ts`, `provider/{claude,codex}UsageLimits.ts` e `NotificationMailbox.ts` | **a.** Largar o `cliproxyApi.ts`. |

**Remover do T3:**
- `cloud/` (T3 Connect), `relay/`, `peer/`, `guest/`, `device/`;
- Clerk (`connectAuth.ts`, `McpOAuth.ts`);
- telemetria (`telemetry/`, `ingest.t3.codes`);
- `ModelManifest.ts` remoto;
- `desktopUpdate/`, `selfUpdate.ts`, `npmRelease.ts`;
- links para `app.t3.codes`;
- `GitHubAppAccess` e `GitHubAppSignIn`;
- `@effect/platform-node` (trocar por `@effect/platform-bun`).

## Bots (VPS): portar do agentes.chat e do Doug

| Feature | Onde (fonte mais limpa primeiro) | Classe e notas |
|---|---|---|
| Protocolo servidor ↔ runner | `A/packages/adapters/src/machine-protocol.ts` (6,5 mil linhas, protocolo 108) e `command-policy.ts` | **b.** Reduzir ao que um container precisa. É um WebSocket em `/api/machines/connect`. |
| Runner (no container do bot) | `A/apps/server/runner/{daemon,handlers,connection,brain,mcp,acp,exec,secrets,command-gate}.ts` e `D/.../brain-antigravity-acp.ts` | **b.** Largar celulares, desktop/VNC, codex-windows e instaladores. |
| Servidor sobe o runner por bot | `D/packages/adapters/src/sandbox-launcher.ts` | **b.** Modelo para "um container por bot". |
| Bot como sessão de CLI | `D/packages/engine/src/cli-session/*`, `conversation-sessions.ts` e `history/*` | **b.** |
| Trabalho paralelo | `D/packages/engine/src/parallel-work.ts` e `steering.ts` | **a/b.** |
| Juízes | `A/packages/engine/src/{judge,continuation,follow-through}.ts` | **a.** O `executor.ts` (8,9 mil linhas) é reescrito em volta do nosso schema. |
| Roteador | `A/packages/engine/src/{router-jev,jev-key}.ts` (**a**) e `router.ts` (**b**). A reserva por modelo pequeno fica em `judge.ts` | Pular o `router-plan`. |
| Aprovações e permissões | `A/packages/engine/src/tools/{gateway,run-policy,scopes,permission}.ts`, `approvals.ts` e `approval-{rules,covers,requests,order}.ts` | **b.** Tirar os 3 ganchos do Composio no `gateway`. As pré-aprovações de rotina estão em `approval-rules`. |
| Proxy de git | `A/packages/engine/src/git/{proxy,credential,signature,pack,inflate,repos}.ts`, `A/apps/server/runner/{git,git-guard}.ts` e `routes/git.ts` | **a/b.** A credencial HMAC vem igual. A origem do token passa a ser o Vault (token master), não o GitHub App. |
| Browser do bot | `A/packages/engine/src/browser/*` (`live.ts`, `handoff.ts`, `profiles.ts`) e `A/apps/server/runner/browser*.ts` | **b.** |
| Proxy de saída anti rede privada | `D/apps/server/src/server-browser/proxy.ts` e `D/packages/engine/src/net-guard.ts` | **a.** Usar em todo container de bot. |
| Internet emprestada | `A/apps/server/runner/{egress,egress-relay,egress-share}.ts`, `A/packages/engine/src/{egress-share,egress-fetch}.ts` e `A/packages/adapters/src/proxy-dial.ts` | **b.** Acrescentar o cartão de aprovação por tarefa. Lado do PC: o servidor da ADE empresta. |
| Memória | `A/packages/adapters/src/search.ts` (pgvector com tsvector e RRF), `A/packages/providers/src/embeddings.ts` (bge-m3) e `A/packages/engine/src/context/*` | search e embeddings **a**; context **b**. Separar a memória global do bot da memória por projeto (F2). |
| Skills | `A/packages/engine/src/{skills,skill-library,skill-updates}.ts` | **b.** |
| Rotinas | `A/packages/engine/src/{cron,rrule}.ts` (**a**), `routines.ts` (reduzido), `routine-hooks.ts`, `A/packages/adapters/src/standard-webhooks.ts`, `git/github-events.ts`, `mail/inbound.ts` (só IMAP) | **b.** As rotas vão para `/webhooks/*` (Funnel). |
| MCP com OAuth | `A/packages/engine/src/connectors/{oauth-mcp,mcp}.ts`, mais o passo `cimdClientId` do D | oauth-mcp **a**; mcp **b** (sem Composio). |
| E-mail | `A/packages/adapters/src/{imap,imap-parse,mail,email}.ts` | **b.** |
| Firecrawl | `D/apps/server/src/firecrawl-local/*` | **a.** |
| WhatsApp | `D/packages/adapters/src/whatsapp.ts` (interface `WhatsAppGateway`) e `D/packages/engine/src/whatsapp/{inbound,brain,send-queue,humanize,tools}` | **b.** Implementar o gateway WhatsMiau no lugar do Evolution Go. Criar os 3 níveis por conversa e por bot. |
| Vault e cripto | `A/packages/engine/src/{crypto,credentials,secrets}.ts`, `vault/seal.ts` e `A/packages/adapters/src/secret-box.ts` | crypto, seal e secret-box **a**; vault **b**. Acrescentar a lista de acesso (bots, projetos, ADE) e a auditoria por uso. |
| Realtime e push | `A/packages/adapters/src/{pubsub,web-push}.ts`, `A/apps/server/src/realtime/ws.ts` e `A/packages/engine/src/web-push.ts` | **a/b.** |
| Canais, DMs e quadro | `A/packages/engine/src/{channels,messages,threads,dms,issues,issue-columns}.ts` | **b.** |
| Auditoria | `D/packages/engine/src/audit-chain.ts` (cadeia de hash, sem UPDATE ou DELETE) e `A/.../agent-audit.ts` | **a.** |
| Instalação, update e backup | `D/docker-compose.yml` (Tailscale serve), `D/install.sh`, `D/packages/setup/src/*`, `D/deploy/backup/backup.sh`, `D/deploy/update/doug-update.sh` e `D/packages/engine/src/server-update.ts` | **b.** O Doug é melhor que o agentes.chat aqui. O deploy por tag vem da nossa Action. |
| Extensão | `D/apps/extension/src/*` (sem framework: `tab-driver`, `background/debugger-hub`, `protocol`, `panel`) e `D/packages/engine/src/person-browser/*` | **a/b.** Falar com o servidor LOCAL da ADE (MCP local), e não com a VPS. |

**Não portar:**
- billing e limites (`billing-link`, `plan-*`, `budget-*`, `usage-pause`, `limits`, waitlists);
- Composio;
- o modelo multi-tenant (`organizations`, `invite-*`, `roles`, `workspace-deletion`, provisionamento de máquinas na nuvem);
- `operator*`, `push-relay`, telemetria e analytics;
- `right-hand-*`, `live/*` e `office/*`;
- celulares e Apple no runner;
- desktop VNC;
- portal e aprovação de cliente do Doug;
- o truque `EXTRA_COLUMNS` (usar migrações de verdade).

## O que isso muda nas decisões
- **D5 "API direta" na ADE:** o T3 não tem esse provedor, então ele é construído do zero no M5. Os outros vêm do T3.
- **D6 permissão automática:** o modo `auto` do T3 cobre direto.
- **G2 token master:** o proxy de git do agentes.chat já separa o token do container. Só muda de onde vem o token (o Vault).
- Tudo que vem do agentes.chat e do Doug é AGPL. O disruptive é AGPL, então é compatível (J5).
