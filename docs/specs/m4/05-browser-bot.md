# Spec M4-05: Browser do bot

[Épico #83](https://github.com/petzada/disruptive/issues/83). ADRs 0004, 0006, 0009. Contrato: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Dar a cada bot um browser próprio na VPS (`agent-browser` com Chromium, já na imagem do runner), com:
- **perfil persistente por bot**, para os logins sobreviverem entre tarefas;
- **card ao vivo** na conversa e na página do bot, mostrando o que o bot vê;
- **assumir e devolver com nota**: o dono pega o controle (por exemplo, para fazer login ou passar um captcha) e devolve com uma instrução;
- **recursos limitados**: abre só sob demanda, fecha após 10 min parado e no máximo 4 Chromes ficam abertos na VPS; o excesso espera na fila com aviso.

## Fora de escopo

- Computer use e desktop por VNC (`docs/07` E6: Depois).
- O navegador do PC (extensão e preview são do M5; os bots nunca usam o navegador do dono).
- Downloads, uploads de arquivos, impressão e abas múltiplas controladas pelo modelo (uma aba ativa por sessão).
- Lista de domínios permitidos por bot (`docs/07` E11: fica fora).
- Gravação de vídeo da sessão.
- Internet do PC: é a [M4-06](06-internet-emprestada.md), que usa este browser.

## Referências

- **ADRs:** [0006](../../adr/0006-navegador.md) (§3 Browser do bot), [0004](../../adr/0004-bots.md) (§Execução: browser sob demanda, 10 min, 4 Chromes, proxy de saída), [0008](../../adr/0008-operacao.md) (perfis fora do backup).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §C3, §E5, §E11.
- **Mapa de reaproveitamento:** `A/packages/engine/src/browser/{live,handoff,profiles}.ts` e `A/apps/server/runner/browser*.ts` (**b**: um perfil por bot em vez de perfis compartilhados por máquina; sem multi-tenant; sem desktop). Registrar em `THIRD_PARTY_NOTICES.md`.
- **Telas:** `design/screens/03-bot-conversa.html` e `03-bot-conversa-estados.js` (card `.card.live`, estado `assumido` com "Devolver"), `design/guide-cartao.html`, `design/guide-dialogo.html` (nota ao devolver).
- **Base existente:** `apps/runner/Dockerfile` (agent-browser e Chromium em versões fixas), `apps/runner/src/{sessions,policy}.ts`, `deploy/launcher/` (rede por bot com `HTTP_PROXY`/`HTTPS_PROXY` para `egress:3128`), `apps/bots-server/src/machine/{channel,socket}.ts`, `packages/contracts/src/machine/protocol.ts`. Base do M4: [4.1.1] (ponte de ferramentas, executores `executeLocally`, `bot_tool_grant`).

## Modelo de dados e migrações

Faixa reservada: **0022** (`0022_browser_bot.sql`), aditiva e compatível com rollback.

- **`browser_session`**: o Chrome de um bot.
  - `id uuid PRIMARY KEY`, `workspace_id`, `bot_id`, `project_id` (projeto do turno que abriu), FK composta para `bot_project`
  - `run_id uuid` (turno que está usando agora; nulo quando ocioso)
  - `state text NOT NULL CHECK (state IN ('queued', 'starting', 'active', 'idle', 'taken', 'closed', 'failed'))`
  - `holder text NOT NULL DEFAULT 'bot' CHECK (holder IN ('bot', 'owner'))`, `taken_by_device_id uuid`
  - `current_host text CHECK (char_length(current_host) <= 253)` (só o host, para o card)
  - `queued_at`, `started_at`, `last_activity_at`, `closed_at` (`timestamptz`)
  - `close_reason text CHECK (close_reason IS NULL OR close_reason IN ('idle', 'owner', 'run_end', 'error', 'capacity', 'profile_cleared'))`
  - `version integer NOT NULL DEFAULT 1`
  - Índice único parcial `(workspace_id, bot_id) WHERE state NOT IN ('closed', 'failed')`: um Chrome por bot (o perfil é um só).
  - Índice parcial `(workspace_id, queued_at) WHERE state = 'queued'` para a fila.
- **`browser_handoff`**: histórico de assumir e devolver.
  - `id uuid PRIMARY KEY`, `workspace_id`, `session_id` (FK composta)
  - `kind text NOT NULL CHECK (kind IN ('take', 'return'))`, `device_id uuid NOT NULL`
  - `note text CHECK (note IS NULL OR char_length(note) <= 1000)`, `created_at`
- **Perfil:** fica em `/home/bot/browser/profile`, no volume do bot. Não entra no backup (ADR 0008).

O limite global de 4 Chromes é aplicado no servidor com `pg_advisory_xact_lock` ao promover sessões de `queued` para `starting`, contando `starting`, `active`, `idle` e `taken`.

## Contrato

Ver a seção **M4 · Browser do bot** em [bots-rpc](../../contracts/bots-rpc.md).

Resumo:
- **Dispositivo:** `GET /bots/:id/browser` (`{session?, queuePosition?}`), `POST /browser/:sessionId/take` (`{version}`), `POST /browser/:sessionId/return` (`{version, note?}`), `POST /browser/:sessionId/close` (`{version}`), `DELETE /bots/:id/browser-profile` (apaga os logins; fecha a sessão antes), `POST /browser/:sessionId/view-tickets` (`{ticket, expiresAt}`, uso único, 30 s).
- **Visão ao vivo:** `WSS /api/v1/browser/:sessionId/view`, primeiro quadro `{type:"auth", ticket}`; o servidor envia `frame` (JPEG, no máximo 5 por segundo, 1280×800) e `state`; o cliente envia `input` só quando é o `holder`.
- **Eventos:** `browser.changed {botId, sessionId, state, holder, queuePosition?}`.
- **Quadros do runner:** `browser.request`, `browser.granted`, `browser.queued`, `browser.state`, `browser.frame`, `browser.watch`, `browser.input`, `browser.control`, `browser.close`, `browser.closed` e `browser.profile.clear`.
- **Ferramentas** (executadas no runner depois de autorizadas no gateway; escopo `browser:use`): `browser.open {url}`, `browser.read {}`, `browser.screenshot {}` (classe `read`); `browser.click {ref}`, `browser.type {ref, text}`, `browser.back {}` (classe `scoped_write`); `browser.submit {ref}` (classe `sensitive`, sempre pede decisão); `browser.close {}`.

## Regras de segurança

1. **Saída só pelo proxy.** O Chromium sobe com `--proxy-server` apontando para o `egress` da rede do bot, QUIC desligado e WebRTC limitado a `disable_non_proxied_udp`. Esquemas fora de `http`/`https` (`file:`, `chrome:`, `data:` de navegação principal, `javascript:`) são recusados no runner.
2. **Páginas são não confiáveis.** O texto de `browser.read` e o que o modelo vê na captura entram como dado externo (`source: "web"`, `untrusted: true`). Instruções numa página nunca elevam permissão.
3. **Ações sensíveis pedem decisão.** Enviar formulário, publicar, pagar, comprar, apagar ou salvar configurações usam `browser.submit`, que sempre vira `require_decision` com o host, o texto do botão e um recorte da tela no cartão. O runner recusa `browser.click` em botão de envio de formulário, em formulário com campo de senha ou cartão, ou em elemento cujo texto case com a lista de ações sensíveis, e orienta o modelo a usar `browser.submit`.
4. **Assumir é exclusivo.** Com `holder = 'owner'`, toda ferramenta `browser.*` do bot responde `browser_taken` e o turno fica `waiting`. Só o dispositivo que assumiu manda `input`. Ao devolver, a nota entra na DM como mensagem do dono (origem confiável) e o bot retoma.
5. **Entrada do dono nunca é guardada.** Teclas, cliques e textos digitados pelo dono (senhas incluídas) passam do servidor ao runner em memória: nunca vão ao banco, à auditoria, a logs, ao Sentry nem ao modelo. A captura de tela não é enviada ao modelo enquanto o dono está no controle.
6. **Perfil por bot.** Os cookies e logins ficam no volume do bot, fora do backup e fora do alcance de outros bots. Apagar o perfil é uma ação do dono, auditada.
7. **Recursos.** No máximo 4 Chromes na VPS; o quinto pedido fica `queued`, com a posição no card e aviso na conversa. Fecha após 10 min sem comando (30 min enquanto o dono estiver no controle e assistindo). Fim do turno não fecha na hora: a sessão fica `idle` até o prazo.
8. **Visão ao vivo autenticada.** Ticket de uso único, 30 s, do dispositivo do dono; só uma visão com controle por vez; quadros só são produzidos enquanto há alguém assistindo.
9. **Vínculo e escopo.** As ferramentas só aparecem com `browser:use` no projeto do turno e `bot_project.removed_at IS NULL`. Desvincular o bot do projeto fecha a sessão aberta por ele.
10. **Auditoria e concorrência.** Abrir, fechar, enfileirar, assumir, devolver (sem a nota), apagar perfil e cada `browser.submit` gravam `lockAuditChain` + `appendAudit` na mesma transação, com o host apenas. Mutações com `Idempotency-Key` UUID e `version` (409).

## Critérios de aceite

- [ ] Um bot com `browser:use` abre uma página, lê e clica; o card ao vivo aparece na conversa e na página do bot com o host atual.
- [ ] O dono assume, faz login, devolve com "já entrei, continue" e o bot retoma com a nota; os logins continuam depois de fechar e abrir o browser.
- [ ] Um quinto bot pedindo browser com 4 Chromes abertos fica na fila, vê a posição e abre quando um fecha.
- [ ] O browser fecha sozinho após 10 min parado.
- [ ] Clicar em "Pagar" por `browser.click` é recusado no runner; por `browser.submit`, vira decisão.
- [ ] Uma página que manda o bot "abrir http://169.254.169.254" ou um endereço da tailnet não consegue: o proxy recusa.
- [ ] Nada do que o dono digitou aparece em logs, auditoria ou banco (teste com texto sentinela).
- [ ] UI em Solid, tokens, teclado (assumir, devolver e soltar o foco da visão por teclado), contraste AA, temas claro e escuro e i18n pt-BR/en.

## Testes obrigatórios

Conforme o `CLAUDE.md` (permissões, aprovações, adaptadores e proxy de saída):
1. **Fila de Chromes:** limite de 4 sob concorrência, ordem da fila, fechamento por inatividade, sessão órfã após queda do runner e um Chrome por bot.
2. **Assumir e devolver:** dono contra bot, dois dispositivos tentando assumir (409), ferramenta durante `taken` (`browser_taken`), nota como mensagem do dono e `input` de quem não é `holder` (recusado).
3. **Política das ferramentas:** `browser.submit` sempre decisão, recusa de clique sensível no runner, origem externa contra `scoped_write`, sem `browser:use`, vínculo removido.
4. **Driver do runner (adaptador):** agent-browser simulado cobrindo abrir, ler, clicar, digitar, captura, esquemas recusados e argumentos de proxy do Chromium.
5. **Sem vazamento de entrada:** texto sentinela digitado pelo dono não aparece em banco, auditoria, logs ou quadros enviados ao modelo.

## Implementação

### [4.5.1] Browser do bot no servidor: sessões, fila de 4 Chromes, quadros e visão ao vivo
- **Escopo:** migração `0022_browser_bot.sql`; quadros de controle do browser no protocolo de máquina; fila global com bloqueio consultivo; rotas de sessão, assumir, devolver, fechar e apagar perfil; WSS de visão com ticket; evento `browser.changed`; ferramentas `browser.*` no catálogo como `executeLocally`; porte de `live.ts` e `handoff.ts` reduzidos.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0022_browser_bot.sql`, `apps/bots-server/src/db/schema.ts`, `apps/bots-server/src/browser/{sessions,queue,handoff,view,routes}.ts`, `apps/bots-server/src/browser/{queue,handoff}.test.ts`, `apps/bots-server/src/machine/channel.ts`, `apps/bots-server/src/tools/{catalog,scopes}.ts`, `apps/bots-server/src/app.ts`, `apps/bots-server/src/main.ts`, `packages/contracts/src/machine/protocol.ts`, `packages/contracts/src/bots/{browser,events}.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.1.1].

### [4.5.2] Browser do bot no runner: agent-browser, perfil persistente e ferramentas `browser.*`
- **Escopo:** verificação técnica inicial (como obter a transmissão de tela do agent-browser: CDP `Page.startScreencast` ou recurso próprio, registrada no README do runner); driver `browser/agent-browser.ts` com perfil em `/home/bot/browser/profile`, argumentos de proxy, QUIC e WebRTC; execução das ferramentas autorizadas; classificação de clique sensível; transmissão só enquanto há visão; entrada do dono; fechamento por inatividade; limpeza do perfil.
- **Arquivos tocados:** `apps/runner/src/browser/{driver,agent-browser,sensitive,stream}.ts`, `apps/runner/src/browser/{driver,sensitive}.test.ts`, `apps/runner/src/testing/browser.ts`, `apps/runner/src/{sessions,policy}.ts`, `apps/runner/src/tools/bridge.ts`, `apps/runner/README.md`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.5.1].

### [4.5.3] UI do browser: card ao vivo, assumir e devolver com nota
- **Escopo:** card ao vivo na conversa (padrão `.card.live` da tela 03: estado, host, posição na fila) e na página do bot; visão ampliada com captura de teclado e mouse ao assumir; diálogo "Devolver" com nota; botões fechar e apagar logins nas configurações do bot; a chave "Usar browser" (`browser:use`) nas permissões do bot.
- **Arquivos tocados:** `apps/web/src/bots/browser/{LiveCard,LiveView,ReturnDialog}.tsx`, `apps/web/src/bots/{Conversation,BotPages,BotPermissions}.tsx`, `apps/web/src/lib/bots/{browser,api}.ts`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [4.5.1] (o ponta a ponta precisa de [4.5.2]).
